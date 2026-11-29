import {
  BotId,
  BotInboxItemId,
  BotPlaybookId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ScheduledTaskId,
  ThreadId,
  type BotInboxItem,
  type BotPlaybook,
  type BotSummary,
  type ScheduledTask,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";

import { Dialog } from "../ui/dialog";
import {
  BotHandoffDialogContent,
  botHandoffInitialTargetId,
  botHandoffTargetBots,
  filterBotHandoffTargets,
} from "./BotHandoffDialog";
import { BotInboxStrip } from "./BotInboxStrip";
import { BotWorkspaceView } from "./BotWorkspaceView";
import {
  botSchedulesForBot,
  botScheduleUpsertInput,
  botWorkflowRecordingStarted,
  botWorkflowRecordingStopped,
  respondToBotInboxItem,
  runBotPlaybookNow,
} from "./BotWorkspaceView.logic";

vi.mock(import("gt-react"), async (importOriginal) => {
  const actual = await importOriginal();
  const resolve = (source: string, variables?: Record<string, unknown>) => {
    const decoded = actual.decodeOptions(source);
    const base = typeof decoded?.$_source === "string" ? decoded.$_source : source;
    const values = typeof decoded?.$_source === "string" ? decoded : (variables ?? {});
    return base.replace(/\{(\w+)\}/g, (match, key: string) =>
      key in values ? String(values[key]) : match,
    );
  };
  return {
    ...actual,
    T: (({ children }: { readonly children: ReactNode }) => children) as never,
    useGT: (() => resolve) as never,
    useLocale: (() => "en-US") as never,
    useMessages: (() => resolve) as never,
  };
});

const workspaceViewFixture = vi.hoisted(() => {
  const bot = {
    id: "bot:a",
    name: "Ada",
    handle: "ada",
    title: "Repository operator",
    rolePrompt: "You are Ada.",
    identityHash: "a".repeat(64),
    avatar: { kind: "monogram", value: "AD", color: "blue" },
    preferredModelSelection: { instanceId: "claude", model: "sonnet" },
    defaultRuntimeMode: "full-access",
    assignedProjectIds: ["project:a"],
    skillNames: [],
    connectedAppIds: [],
    browserProfileId: null,
    mainThreadId: "thread:a",
    memoryRoot: "/tmp/ada",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    archivedAt: null,
    activity: "idle",
    pendingApprovalsCount: 0,
    pendingQuestionsCount: 0,
    activeThreadsCount: 0,
    unreadCount: 0,
    identityDrift: false,
  };
  const threadShell = {
    id: "thread:a",
    title: "Ada main thread",
    projectId: "project:a",
    runtime: { status: "idle" },
    runtimeMode: "full-access",
    interactionMode: "default",
    modelSelection: { instanceId: "claude", model: "sonnet" },
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  return {
    bot,
    inboxItems: [] as unknown[],
    navigate: vi.fn(),
    threadShell,
    queriedKinds: [] as string[],
  };
});

vi.mock("@effect/atom-react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@effect/atom-react")>()),
  useAtomValue: (atom: unknown) =>
    atom === "bots-list-status"
      ? "ready"
      : atom === "bots-list"
        ? [workspaceViewFixture.bot]
        : null,
}));

vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useNavigate: () => workspaceViewFixture.navigate,
}));

vi.mock("~/components/ChatView", () => ({ default: () => "chat-view" }));
vi.mock("~/components/ThreadRouteView", () => ({ useOpenThreadFamily: () => undefined }));
vi.mock("~/components/preview/openPreviewSession", () => ({
  openPreviewSession: vi.fn(async () => ({ _tag: "Success", value: { tabId: "tab:a" } })),
}));
vi.mock("~/components/preview/usePreviewSession", () => ({ usePreviewSession: () => undefined }));
vi.mock("~/components/ui/sidebar", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/components/ui/sidebar")>()),
  SidebarInset: ({ children, className }: { children?: ReactNode; className?: string }) => (
    <div className={className}>{children}</div>
  ),
}));
vi.mock("~/components/ui/toast", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/components/ui/toast")>()),
  toastManager: { add: vi.fn() },
}));
vi.mock("~/hooks/useSettings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/hooks/useSettings")>()),
  useClientSettings: (selector: (settings: { browserProfiles: [] }) => unknown) =>
    selector({ browserProfiles: [] }),
}));
vi.mock("~/previewStateStore", () => ({ useThreadPreviewState: () => ({ activeTabId: null }) }));
vi.mock("~/rightPanelStore", () => ({
  useRightPanelStore: { getState: () => ({ openBrowser: vi.fn() }) },
}));
vi.mock("~/state/entities", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/entities")>()),
  useProjects: () => [{ id: "project:a", title: "t3code", environmentId: "environment:a" }],
  useQuietThreadShell: () => workspaceViewFixture.threadShell,
  useQuietThreadShells: () => [workspaceViewFixture.threadShell],
}));
vi.mock("~/state/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/environments")>()),
  usePrimaryEnvironmentId: () => "environment:a",
}));
vi.mock("~/state/preview", () => ({ previewEnvironment: { open: {} } }));
vi.mock("~/state/server", () => ({
  serverEnvironment: { scheduledTasksLive: () => ({ kind: "scheduled-tasks" }) },
}));
vi.mock("~/state/threads", () => ({
  threadEnvironment: { startTurn: {} },
  useEnvironmentThread: () => ({ data: { _tag: "None" } }),
}));
vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: () => vi.fn(async () => ({ _tag: "Success", value: {} })),
}));
vi.mock("~/state/use-orchestration-command", () => ({
  useOrchestrationCommand: () => vi.fn(async () => ({ _tag: "Success", value: {} })),
}));
vi.mock("~/state/query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/query")>()),
  useEnvironmentQuery: (query: null | { kind?: string }) => {
    if (query?.kind !== undefined) {
      workspaceViewFixture.queriedKinds.push(query.kind);
    }
    const data =
      query?.kind === "inbox"
        ? { items: workspaceViewFixture.inboxItems }
        : query?.kind === "memory"
          ? { files: [], identityDrift: false }
          : query?.kind === "playbooks"
            ? { playbooks: [] }
            : query?.kind === "handoffs"
              ? { handoffs: [] }
              : query?.kind === "managed-threads"
                ? { threadIds: ["thread:a"] }
                : query?.kind === "connected-apps"
                  ? { apps: [] }
                  : query?.kind === "scheduled-tasks"
                    ? { tasks: [] }
                    : undefined;
    return { data, error: null, isPending: false, refresh: vi.fn() };
  },
}));
vi.mock("~/state/bots", () => {
  const command = () => vi.fn(async () => ({ _tag: "Success", value: {} }));
  return {
    botConnectedAppsCatalogAtom: { kind: "connected-apps" },
    botHandoffsAtom: () => ({ kind: "handoffs" }),
    botInboxAtom: () => ({ kind: "inbox" }),
    botManagedThreadsAtom: () => ({ kind: "managed-threads" }),
    botMemoryAtom: () => ({ kind: "memory" }),
    botPlaybooksAtom: () => ({ kind: "playbooks" }),
    botsDefaultModelSelectionAtom: "bots-default-model",
    botsSettingsLoadedAtom: "bots-settings-loaded",
    refreshBotSettings: () => undefined,
    refreshBotManageLists: () => undefined,
    botsListAtom: "bots-list",
    botsListStatusAtom: "bots-list-status",
    useBotsSupported: () => true,
    useCreateBotHandoff: command,
    useCreateBrowserProfileForBot: () => vi.fn(async () => null),
    useDeleteBotScheduledTask: command,
    useDismissBotInbox: command,
    useEnsureBotMainThread: command,
    useLaunchBotThread: command,
    useRespondToBotInbox: command,
    useRunBotScheduledTaskNow: command,
    useSaveBotPlaybook: command,
    useStartBotWorkflow: command,
    useStopBotWorkflow: command,
    useToggleBotScheduledTask: command,
    useUpdateBot: command,
    useUpsertBotScheduledTask: command,
    useWriteBotMemoryFile: command,
  };
});
vi.mock("./BotWorkspaceRightPanel", () => ({
  BotWorkspaceRightPanel: () => "manage-panel",
}));

const at = "2026-01-01T00:00:00.000Z";
const projectId = ProjectId.make("project:a");
const threadId = ThreadId.make("thread:a");
const sha = "a".repeat(64);

const bot: BotSummary = {
  id: BotId.make("bot:a"),
  name: "Ada",
  handle: "ada",
  title: "Repository operator",
  rolePrompt: "You are Ada.",
  identityHash: sha,
  avatar: { kind: "monogram", value: "AD", color: "blue" },
  preferredModelSelection: { instanceId: ProviderInstanceId.make("claude"), model: "sonnet" },
  defaultRuntimeMode: "full-access",
  assignedProjectIds: [projectId],
  skillNames: [],
  connectedAppIds: [],
  browserProfileId: null,
  mainThreadId: threadId,
  memoryRoot: "/tmp/ada",
  createdAt: at,
  updatedAt: at,
  archivedAt: null,
  activity: "idle",
  pendingApprovalsCount: 0,
  pendingQuestionsCount: 0,
  activeThreadsCount: 0,
  unreadCount: 0,
  identityDrift: false,
};

const targetBot: BotSummary = {
  ...bot,
  id: BotId.make("bot:b"),
  name: "Grace",
  handle: "grace",
  title: "QA lead",
  avatar: { kind: "monogram", value: "GR", color: "green" },
  activity: "working",
};

function schedule(id: string, managedByBotId: BotId | undefined): ScheduledTask {
  return {
    id: ScheduledTaskId.make(id),
    title: id,
    prompt: "Run the routine.",
    enabled: true,
    schedule: { type: "interval", everyMs: 3_600_000 },
    projectId,
    threadId: null,
    ...(managedByBotId === undefined ? {} : { managedByBotId }),
    workspaceStrategy: { type: "root" },
    modelSelection: { instanceId: ProviderInstanceId.make("claude"), model: "sonnet" },
    runtimeMode: "full-access",
    interactionMode: "default",
    createdBy: "user",
    creationSource: "web",
    createdAt: at,
    updatedAt: at,
    nextRunAt: null,
    lastRunAt: null,
    lastRunStatus: "never",
    lastRunError: null,
    runCount: 0,
  };
}

const inboxItem: BotInboxItem = {
  id: BotInboxItemId.make("inbox:a"),
  botId: bot.id,
  kind: "user_question",
  status: "pending",
  threadId,
  projectId,
  runtimeRequestId: null,
  runId: null,
  turnItemId: null,
  handoffId: null,
  title: "Need input",
  summary: null,
  payloadJson: null,
  createdAt: at,
  updatedAt: at,
  resolvedAt: null,
};

const playbook: BotPlaybook = {
  id: BotPlaybookId.make("playbook:a"),
  slug: "weekly-review",
  title: "Weekly review",
  description: null,
  relativePath: "playbooks/weekly-review.md",
  content: "Review the repository and report what changed.",
  updatedAt: at,
};

describe("BotWorkspaceView chrome", () => {
  it("renders a minimal header with the manage drawer closed by default", () => {
    workspaceViewFixture.queriedKinds.length = 0;
    const html = renderToStaticMarkup(<BotWorkspaceView botId={BotId.make("bot:a")} />);

    expect(html).toContain("Ada");
    expect(html).toContain("@ada");
    expect(html).toContain("Manage");
    expect(html).toContain("Bot actions");
    expect(html).toContain("chat-view");
    expect(html.match(/<button/g)).toHaveLength(2);
    expect(html).not.toContain("manage-panel");
    expect(html).not.toContain("Handoff to another bot");
    expect(html).not.toContain("Edit bot details");
    expect(html).not.toContain("Recent updates");
    expect(workspaceViewFixture.queriedKinds).toEqual(["inbox"]);
  });

  it("leaves the main thread's requests to its composer and lists the other threads' requests", () => {
    workspaceViewFixture.inboxItems = [
      { ...inboxItem, kind: "permission_approval", title: "Approve on the main thread" },
      {
        ...inboxItem,
        id: BotInboxItemId.make("inbox:b"),
        kind: "permission_approval",
        threadId: ThreadId.make("thread:b"),
        title: "Approve on a task thread",
      },
    ];
    try {
      const html = renderToStaticMarkup(<BotWorkspaceView botId={BotId.make("bot:a")} />);
      expect(html).toContain("Approve on a task thread");
      expect(html).not.toContain("Approve on the main thread");
    } finally {
      workspaceViewFixture.inboxItems = [];
    }
  });

  it("shows the bot idle after its runs finish and working while its main thread runs", () => {
    const idle = renderToStaticMarkup(<BotWorkspaceView botId={BotId.make("bot:a")} />);
    expect(idle).toContain("Idle");
    expect(idle).not.toContain("Working");

    const runtime = workspaceViewFixture.threadShell.runtime;
    workspaceViewFixture.threadShell.runtime = { status: "running" };
    try {
      const working = renderToStaticMarkup(<BotWorkspaceView botId={BotId.make("bot:a")} />);
      expect(working).toContain("Working");
    } finally {
      workspaceViewFixture.threadShell.runtime = runtime;
    }
  });
});

describe("BotInboxStrip", () => {
  it("renders nothing for informational updates without an action item", () => {
    const updateItem: BotInboxItem = {
      ...inboxItem,
      id: BotInboxItemId.make("inbox:update"),
      kind: "run_completed",
      title: "Repository audit completed",
    };

    expect(
      renderToStaticMarkup(<BotInboxStrip items={[updateItem]} onOpenThread={vi.fn()} />),
    ).toBe("");
  });

  it("renders only pending approvals and questions as action-required cards", () => {
    const approvalItem: BotInboxItem = {
      ...inboxItem,
      id: BotInboxItemId.make("inbox:approval"),
      kind: "permission_approval",
      title: "Approve the shell command",
    };
    const updateItem: BotInboxItem = {
      ...inboxItem,
      id: BotInboxItemId.make("inbox:update"),
      kind: "pr_update",
      title: "Pull request updated",
    };
    const resolvedQuestion: BotInboxItem = {
      ...inboxItem,
      id: BotInboxItemId.make("inbox:resolved"),
      status: "resolved",
      title: "Resolved question",
    };

    const html = renderToStaticMarkup(
      <BotInboxStrip items={[approvalItem, updateItem, resolvedQuestion]} onOpenThread={vi.fn()} />,
    );

    expect(html).toContain("Action required");
    expect(html).toContain("Approve the shell command");
    expect(html).not.toContain("Recent updates");
    expect(html).not.toContain("Pull request updated");
    expect(html).not.toContain("Resolved question");
  });

  it("points each approval and question at its thread without answering it here", () => {
    const approvalItem: BotInboxItem = {
      ...inboxItem,
      id: BotInboxItemId.make("inbox:approval"),
      kind: "permission_approval",
      title: "Approve the shell command",
      payloadJson: JSON.stringify({
        options: [
          { decision: "accept", label: "Approve" },
          { decision: "decline", label: "Decline" },
        ],
      }),
    };
    const questionItem: BotInboxItem = {
      ...inboxItem,
      payloadJson: JSON.stringify({
        questions: [{ id: "q", header: "Scope", question: "Which branch?", options: [] }],
      }),
    };

    const html = renderToStaticMarkup(
      <BotInboxStrip
        items={[questionItem, approvalItem]}
        onOpenThread={vi.fn()}
        threadContextByThreadId={() => ({ title: "Release checks", projectTitle: "t3code" })}
      />,
    );

    expect(html.match(/<button/g)).toHaveLength(2);
    expect(html.match(/Open thread/g)).toHaveLength(2);
    expect(html).toContain("Release checks");
    expect(html).not.toContain(">Approve<");
    expect(html).not.toContain(">Decline<");
    expect(html).not.toContain("<textarea");
    expect(html).not.toContain("Submit answer");
    expect(html.indexOf("Approve the shell command")).toBeLessThan(html.indexOf("Need input"));
  });
});

describe("BotHandoffDialog", () => {
  it("offers only other active bots and searches their identity fields", () => {
    const archivedTarget: BotSummary = {
      ...targetBot,
      id: BotId.make("bot:archived"),
      archivedAt: at,
    };

    const targets = botHandoffTargetBots([bot, targetBot, archivedTarget], bot.id);

    expect(targets).toEqual([targetBot]);
    expect(filterBotHandoffTargets(targets, "qa")).toEqual([targetBot]);
    expect(filterBotHandoffTargets(targets, "grace")).toEqual([targetBot]);
    expect(filterBotHandoffTargets(targets, "missing")).toEqual([]);
  });

  it("renders the target picker, status, prompt, and inbox handoff helper", () => {
    const html = renderToStaticMarkup(
      <Dialog open>
        <BotHandoffDialogContent
          onClose={vi.fn()}
          onSubmit={vi.fn(async () => {})}
          sourceBot={bot}
          sourceThreadId={threadId}
          targetBots={[targetBot]}
        />
      </Dialog>,
    );

    expect(html).toContain("Hand off to another bot");
    expect(html).toContain("It reports back to Ada when it");
    expect(html).toContain("Search bots");
    expect(html).toContain("Grace");
    expect(html).toContain("@grace");
    expect(html).toContain("QA lead");
    expect(html).toContain("Working");
    expect(html).toContain("@grace gets this task.");
    expect(html).toContain("Hand off");
    // The selected bot is the listbox's only tab stop, so arrow keys move within it.
    expect(html).toMatch(/role="option"[^>]*tabindex="0"|tabindex="0"[^>]*role="option"/);
  });

  it("uses a valid pre-selected target and falls back when it is unavailable", () => {
    expect(botHandoffInitialTargetId([targetBot], targetBot.id)).toBe(targetBot.id);
    expect(botHandoffInitialTargetId([targetBot], BotId.make("bot:missing"))).toBe(targetBot.id);
    expect(botHandoffInitialTargetId([], targetBot.id)).toBeNull();
  });

  it("marks the pre-selected target bot as selected", () => {
    const sentinelBot: BotSummary = {
      ...targetBot,
      id: BotId.make("bot:sentinel"),
      name: "Sentinel",
      handle: "sentinel",
    };
    const html = renderToStaticMarkup(
      <Dialog open>
        <BotHandoffDialogContent
          initialTargetBotId={sentinelBot.id}
          onClose={vi.fn()}
          onSubmit={vi.fn(async () => {})}
          sourceBot={bot}
          sourceThreadId={threadId}
          targetBots={[targetBot, sentinelBot]}
        />
      </Dialog>,
    );

    expect(html.match(/aria-selected="true"/g)).toHaveLength(1);
    expect(html.indexOf('aria-selected="true"')).toBeLessThan(html.indexOf("@sentinel"));
    expect(html.indexOf('aria-selected="true"')).toBeGreaterThan(html.indexOf("@grace"));
  });

  it("explains when the main thread is not ready for a handoff", () => {
    const html = renderToStaticMarkup(
      <Dialog open>
        <BotHandoffDialogContent
          onClose={vi.fn()}
          onSubmit={vi.fn(async () => {})}
          sourceBot={bot}
          sourceThreadId={null}
          targetBots={[targetBot]}
        />
      </Dialog>,
    );

    expect(html).toContain("still opening");
  });
});

describe("BotWorkspaceView live schedule logic", () => {
  it("filters the live scheduled-task list to tasks managed by this bot", () => {
    const own = schedule("schedule:own", bot.id);
    const other = schedule("schedule:other", BotId.make("bot:other"));
    const unmanaged = schedule("schedule:unmanaged", undefined);

    expect(botSchedulesForBot([own, other, unmanaged], bot.id)).toEqual([own]);
  });

  it("builds a scheduled-task upsert owned by the bot", () => {
    expect(
      botScheduleUpsertInput({
        bot,
        title: "Morning triage",
        prompt: "Triage the repository.",
        projectId,
        schedule: { type: "webhook", signature: null },
        modelSelection: bot.preferredModelSelection!,
      }),
    ).toMatchObject({
      title: "Morning triage",
      prompt: "Triage the repository.",
      enabled: true,
      schedule: { type: "webhook", signature: null },
      projectId,
      managedByBotId: bot.id,
      workspaceStrategy: { type: "root" },
      modelSelection: bot.preferredModelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      createdBy: "user",
      creationSource: "web",
    });
  });
});

describe("BotWorkspaceView Show Me recording logic", () => {
  it("maps workflow start and stop RPC results into recording state", () => {
    expect(botWorkflowRecordingStarted({ tabId: "tab:1", startedAt: at })).toEqual({
      status: "recording",
      startedAt: at,
    });

    const steps = [
      {
        action: "click" as const,
        url: "https://example.com",
        timestamp: at,
        ariaLabel: "Save",
      },
    ];
    expect(
      botWorkflowRecordingStopped({
        tabId: "tab:1",
        startedAt: at,
        stoppedAt: "2026-01-01T00:01:00.000Z",
        startUrl: "https://example.com",
        steps,
        markdown: "# Recorded workflow",
      }),
    ).toEqual({
      status: "review",
      steps,
      markdown: "# Recorded workflow",
      startedAt: at,
      stoppedAt: "2026-01-01T00:01:00.000Z",
    });
  });
});

describe("BotWorkspaceView inbox response logic", () => {
  it("forwards approval and question resolution fields to inbox.respond", async () => {
    const respond = vi.fn(async () => AsyncResult.success({ item: inboxItem }));
    const dismiss = vi.fn(async () => AsyncResult.success({ item: inboxItem }));
    const answers = { migration: "Use the existing migration." };

    await respondToBotInboxItem({
      item: inboxItem,
      response: {
        status: "resolved",
        decision: "accept",
        answers,
        feedback: "Approved with notes",
        response: "Use the existing migration.",
      },
      respond,
      dismiss,
    });

    expect(respond).toHaveBeenCalledWith({
      id: inboxItem.id,
      botId: bot.id,
      status: "resolved",
      decision: "accept",
      answers,
      feedback: "Approved with notes",
      response: "Use the existing migration.",
    });
    expect(dismiss).not.toHaveBeenCalled();
  });

  it("routes dismiss actions through inbox.dismiss", async () => {
    const respond = vi.fn(async () => AsyncResult.success({ item: inboxItem }));
    const dismiss = vi.fn(async () => AsyncResult.success({ item: inboxItem }));

    await respondToBotInboxItem({
      item: inboxItem,
      response: { status: "dismissed" },
      respond,
      dismiss,
    });

    expect(dismiss).toHaveBeenCalledWith({ botId: bot.id, itemId: inboxItem.id });
    expect(respond).not.toHaveBeenCalled();
  });
});

describe("BotWorkspaceView playbook run logic", () => {
  it("dispatches the playbook content into the bot main thread immediately", async () => {
    const startTurn = vi.fn(async () => AsyncResult.success({ sequence: 1 }));
    const messageId = MessageId.make("message:a");

    await runBotPlaybookNow({
      environmentId: EnvironmentId.make("environment:a"),
      bot,
      playbook,
      messageId,
      startTurn,
      modelSelection: bot.preferredModelSelection,
    });

    expect(startTurn).toHaveBeenCalledWith({
      environmentId: EnvironmentId.make("environment:a"),
      input: {
        threadId,
        message: {
          messageId,
          role: "user",
          text: playbook.content,
          attachments: [],
        },
        modelSelection: bot.preferredModelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        dispatchMode: "queue",
      },
    });
  });

  it("refuses to dispatch before the bot main thread is ready", async () => {
    const startTurn = vi.fn(async () => AsyncResult.success({ sequence: 1 }));

    await expect(
      runBotPlaybookNow({
        environmentId: EnvironmentId.make("environment:a"),
        bot: { ...bot, mainThreadId: null },
        playbook,
        messageId: MessageId.make("message:b"),
        startTurn,
        modelSelection: null,
      }),
    ).rejects.toThrow("main thread");

    expect(startTurn).not.toHaveBeenCalled();
  });
});
