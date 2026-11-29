import { BotId } from "@t3tools/contracts";
import type { ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "~/index.css";

import { render } from "../../../test/render";
import { BotWorkspaceView } from "./BotWorkspaceView";

const fixture = vi.hoisted(() => {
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
    threadShell,
    subscribedKinds: new Set<string>(),
    lastRenderKinds: new Set<string>(),
    lastRenderAtoms: new Set<string>(),
    refreshedKinds: [] as string[],
  };
});

vi.mock("@effect/atom-react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@effect/atom-react")>()),
  useAtomValue: (atom: unknown) => {
    if (typeof atom === "string") {
      fixture.lastRenderAtoms.add(atom);
    }
    return atom === "bots-list-status" ? "ready" : atom === "bots-list" ? [fixture.bot] : null;
  },
}));

vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useNavigate: () => vi.fn(),
}));

vi.mock("~/components/ChatView", () => ({ default: () => <div>chat-view</div> }));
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
vi.mock("~/previewStateStore", () => ({ useThreadPreviewState: () => ({ activeTabId: null }) }));
vi.mock("~/rightPanelStore", () => ({
  useRightPanelStore: { getState: () => ({ openBrowser: vi.fn() }) },
}));
vi.mock("~/state/entities", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/entities")>()),
  useProjects: () => [{ id: "project:a", title: "t3code", environmentId: "environment:a" }],
  useQuietThreadShell: () => fixture.threadShell,
  useQuietThreadShells: () => [fixture.threadShell],
}));
vi.mock("~/state/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/environments")>()),
  usePrimaryEnvironmentId: () => "environment:a",
}));
vi.mock("~/state/preview", () => ({ previewEnvironment: { open: {} } }));
vi.mock("~/state/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/server")>()),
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
      fixture.subscribedKinds.add(query.kind);
      fixture.lastRenderKinds.add(query.kind);
    }
    const data =
      query?.kind === "inbox"
        ? { items: [] }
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
                    : null;
    return {
      data,
      dataUpdatedAt: 0,
      error: null,
      failure: null,
      isPending: false,
      isSuccess: data !== null,
      refresh: vi.fn(),
    };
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
    refreshBotManageLists: (_registry: unknown, _botId: unknown, lists: ReadonlyArray<string>) => {
      fixture.refreshedKinds.push(...lists);
    },
    botsListAtom: "bots-list",
    botsListStatusAtom: "bots-list-status",
    useBotsSupported: () => true,
    useConfigureBotConnectedApp: command,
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
vi.mock("./BotModelPicker", () => ({ BotPreferredModelPicker: () => null }));

it("does not mount manage-sheet queries while Manage is closed and loads them on demand, but always reads the default model", async () => {
  fixture.subscribedKinds.clear();
  fixture.lastRenderKinds.clear();
  fixture.lastRenderAtoms.clear();
  await using _screen = await render(<BotWorkspaceView botId={BotId.make("bot:a")} />);

  await expect.element(page.getByText("chat-view")).toBeVisible();
  expect([...fixture.subscribedKinds]).toEqual(["inbox"]);
  expect(fixture.lastRenderAtoms.has("bots-default-model")).toBe(true);

  fixture.lastRenderKinds.clear();
  fixture.lastRenderAtoms.clear();
  await userEvent.click(page.getByRole("button", { name: "Manage" }));
  await expect.element(page.getByRole("tab", { name: "Threads" })).toBeVisible();
  expect([...fixture.lastRenderKinds].toSorted()).toEqual(["handoffs", "inbox", "managed-threads"]);
  expect(fixture.lastRenderAtoms.has("bots-default-model")).toBe(true);
  expect(fixture.subscribedKinds.has("memory")).toBe(false);
  expect(fixture.subscribedKinds.has("playbooks")).toBe(false);
  expect(fixture.subscribedKinds.has("scheduled-tasks")).toBe(false);
  expect(fixture.subscribedKinds.has("connected-apps")).toBe(false);

  fixture.lastRenderKinds.clear();
  fixture.lastRenderAtoms.clear();
  await userEvent.click(page.getByRole("tab", { name: "Memory" }));
  await expect.element(page.getByRole("tab", { name: "Memory", selected: true })).toBeVisible();
  expect([...fixture.lastRenderKinds].toSorted()).toEqual(["inbox", "memory"]);
  expect(fixture.lastRenderAtoms.has("bots-default-model")).toBe(true);

  fixture.lastRenderKinds.clear();
  fixture.lastRenderAtoms.clear();
  await userEvent.click(page.getByRole("tab", { name: "Browser" }));
  await expect.element(page.getByRole("tab", { name: "Browser", selected: true })).toBeVisible();
  expect([...fixture.lastRenderKinds].toSorted()).toEqual(["inbox", "playbooks"]);
  expect(fixture.lastRenderAtoms.has("bots-default-model")).toBe(true);

  fixture.lastRenderKinds.clear();
  fixture.lastRenderAtoms.clear();
  await userEvent.click(page.getByRole("tab", { name: "Playbooks" }));
  await expect.element(page.getByRole("tab", { name: "Playbooks", selected: true })).toBeVisible();
  expect([...fixture.lastRenderKinds].toSorted()).toEqual(["inbox", "memory", "playbooks"]);
  expect(fixture.lastRenderAtoms.has("bots-default-model")).toBe(true);

  fixture.lastRenderKinds.clear();
  fixture.lastRenderAtoms.clear();
  await userEvent.click(page.getByRole("tab", { name: "Schedules" }));
  await expect.element(page.getByRole("tab", { name: "Schedules", selected: true })).toBeVisible();
  expect([...fixture.lastRenderKinds].toSorted()).toEqual(["inbox", "scheduled-tasks"]);
  expect(fixture.lastRenderAtoms.has("bots-default-model")).toBe(true);

  fixture.lastRenderKinds.clear();
  fixture.lastRenderAtoms.clear();
  await userEvent.click(page.getByRole("tab", { name: "Apps" }));
  await expect.element(page.getByRole("tab", { name: "Apps", selected: true })).toBeVisible();
  expect([...fixture.lastRenderKinds].toSorted()).toEqual(["connected-apps", "inbox"]);
  expect(fixture.lastRenderAtoms.has("bots-default-model")).toBe(true);

  // Closing Manage tears down all Manage queries, leaving only inbox live.
  fixture.lastRenderKinds.clear();
  fixture.lastRenderAtoms.clear();
  await userEvent.keyboard("{Escape}");
  await expect
    .element(page.getByRole("button", { name: "Manage" }))
    .toHaveAttribute("aria-expanded", "false");
  expect([...fixture.lastRenderKinds].toSorted()).toEqual(["inbox"]);
  expect(fixture.lastRenderAtoms.has("bots-default-model")).toBe(true);

  // Opening Edit Bot mounts connected-apps without mounting other Manage queries.
  fixture.lastRenderKinds.clear();
  fixture.lastRenderAtoms.clear();
  await userEvent.click(page.getByRole("button", { name: "Bot actions" }));
  await userEvent.click(page.getByRole("menuitem", { name: /Edit bot/ }));
  await expect.element(page.getByRole("dialog")).toBeVisible();
  expect([...fixture.lastRenderKinds].toSorted()).toEqual(["connected-apps", "inbox"]);
  expect(fixture.lastRenderAtoms.has("bots-default-model")).toBe(true);
});

it("re-reads a Manage tab's cached lists when the tab is shown again", async () => {
  fixture.refreshedKinds.length = 0;
  await using _screen = await render(<BotWorkspaceView botId={BotId.make("bot:a")} />);
  await expect.element(page.getByText("chat-view")).toBeVisible();
  expect(fixture.refreshedKinds).toEqual([]);

  await userEvent.click(page.getByRole("button", { name: "Manage" }));
  await expect.element(page.getByRole("tab", { name: "Threads" })).toBeVisible();
  expect(fixture.refreshedKinds).toEqual(["handoffs", "managedThreads"]);

  fixture.refreshedKinds.length = 0;
  await userEvent.click(page.getByRole("tab", { name: "Playbooks" }));
  await expect.element(page.getByRole("tab", { name: "Playbooks", selected: true })).toBeVisible();
  expect(fixture.refreshedKinds).toEqual(["memory", "playbooks"]);

  // Browser reads the playbooks Playbooks already keeps live, so nothing is re-read.
  fixture.refreshedKinds.length = 0;
  await userEvent.click(page.getByRole("tab", { name: "Browser" }));
  await expect.element(page.getByRole("tab", { name: "Browser", selected: true })).toBeVisible();
  expect(fixture.refreshedKinds).toEqual([]);
  await userEvent.click(page.getByRole("tab", { name: "Playbooks" }));
  await expect.element(page.getByRole("tab", { name: "Playbooks", selected: true })).toBeVisible();
  expect(fixture.refreshedKinds).toEqual(["memory"]);

  fixture.refreshedKinds.length = 0;
  await userEvent.keyboard("{Escape}");
  await expect
    .element(page.getByRole("button", { name: "Manage" }))
    .toHaveAttribute("aria-expanded", "false");
  expect(fixture.refreshedKinds).toEqual([]);
  await userEvent.click(page.getByRole("button", { name: "Manage" }));
  await expect.element(page.getByRole("tab", { name: "Playbooks", selected: true })).toBeVisible();
  expect(fixture.refreshedKinds).toEqual(["memory", "playbooks"]);
});
