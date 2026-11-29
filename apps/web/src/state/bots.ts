import { createBotEnvironmentAtoms } from "@t3tools/client-runtime/state/bots";
import type { AtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  BROWSER_PROFILE_MAX_COUNT,
  resolveBrowserProfiles,
  type BotConnectedAppConfigureInput,
  type BotConnectedAppConfigureResult,
  type BotCreateInput,
  type BotEnsureMainThreadResult,
  type BotHandoffCreateInput,
  type BotHandoffListInput,
  type BotHandoffMutationResult,
  type BotId,
  type BotInboxItemId,
  type BotInboxListInput,
  type BotInboxRespondInput,
  type BotListResult,
  type BotMemoryListInput,
  type BotMemoryWriteInput,
  type BotPlaybookListInput,
  type BotPlaybookSaveInput,
  type BotSettingsResult,
  type BotSettingsUpdateInput,
  type BotThreadsLaunchInput,
  type BotThreadsListInput,
  type BotUpdateInput,
  type BotWorkflowStartInput,
  type BotWorkflowStartResult,
  type BotWorkflowStopInput,
  type BotWorkflowStopResult,
  type BrowserProfile,
  type EnvironmentId,
  type ScheduledTaskSetEnabledInput,
  type ScheduledTaskDeleteInput,
  type ScheduledTaskRunNowInput,
  type ScheduledTaskUpsertInput,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

import { useAtomValue } from "@effect/atom-react";

import { connectionAtomRuntime } from "../connection/runtime";
import {
  ensureClientSettingsHydrated,
  persistClientSettingsUpdate,
  useUpdatePrimarySettings,
} from "../hooks/useSettings";
import { usePrimaryEnvironmentId } from "./environments";
import { primaryEnvironmentIdAtom } from "./primaryEnvironment";
import { primaryServerConfigAtom, serverEnvironment } from "./server";
import { useAtomCommand } from "./use-atom-command";

const botEnvironment = createBotEnvironmentAtoms(connectionAtomRuntime);

const botsSupportedAtom = Atom.make((get): boolean => {
  const config = get(primaryServerConfigAtom);
  return config?.environment.capabilities.bots === true;
}).pipe(Atom.withLabel("web-bots-supported"));

const EMPTY_BOT_LIST: BotListResult = { bots: [] };
const primaryBotsLiveAtom = Atom.make((get) => {
  const environmentId = get(primaryEnvironmentIdAtom);
  if (environmentId === null || !get(botsSupportedAtom)) {
    return AsyncResult.success(EMPTY_BOT_LIST);
  }
  return get(botEnvironment.live({ environmentId, input: {} }));
}).pipe(Atom.withLabel("web-primary-bots-live"));

export const botsListAtom = Atom.make((get) => {
  const result = get(primaryBotsLiveAtom);
  return result._tag === "Success" ? result.value.bots : EMPTY_BOT_LIST.bots;
}).pipe(Atom.withLabel("web-primary-bots-list"));

/** Whether the bot list has arrived, so a bot missing from it is really gone. */
export const botsListStatusAtom = Atom.make((get): "loading" | "ready" | "error" => {
  const result = get(primaryBotsLiveAtom);
  if (result._tag === "Success") return "ready";
  return result._tag === "Failure" ? "error" : "loading";
}).pipe(Atom.withLabel("web-primary-bots-list-status"));

function emptyResult<A>(value: A) {
  return AsyncResult.success(value);
}

export const botInboxAtom = Atom.family((botId: BotId) =>
  Atom.make((get) => {
    const environmentId = get(primaryEnvironmentIdAtom);
    if (environmentId === null || !get(botsSupportedAtom)) return emptyResult({ items: [] });
    const input: BotInboxListInput = { botId };
    return get(botEnvironment.inbox({ environmentId, input }));
  }).pipe(Atom.withLabel(`web-bot-inbox:${botId}`)),
);

export const botMemoryAtom = Atom.family((botId: BotId) =>
  Atom.make((get) => {
    const environmentId = get(primaryEnvironmentIdAtom);
    if (environmentId === null || !get(botsSupportedAtom)) {
      return emptyResult({ files: [], identityDrift: false });
    }
    const input: BotMemoryListInput = { botId };
    return get(botEnvironment.memory({ environmentId, input }));
  }).pipe(Atom.withLabel(`web-bot-memory:${botId}`)),
);

export const botPlaybooksAtom = Atom.family((botId: BotId) =>
  Atom.make((get) => {
    const environmentId = get(primaryEnvironmentIdAtom);
    if (environmentId === null || !get(botsSupportedAtom)) return emptyResult({ playbooks: [] });
    const input: BotPlaybookListInput = { botId };
    return get(botEnvironment.playbooks({ environmentId, input }));
  }).pipe(Atom.withLabel(`web-bot-playbooks:${botId}`)),
);

export const botHandoffsAtom = Atom.family((botId: BotId) =>
  Atom.make((get) => {
    const environmentId = get(primaryEnvironmentIdAtom);
    if (environmentId === null || !get(botsSupportedAtom)) return emptyResult({ handoffs: [] });
    const input: BotHandoffListInput = { botId };
    return get(botEnvironment.handoffs({ environmentId, input }));
  }).pipe(Atom.withLabel(`web-bot-handoffs:${botId}`)),
);

export const botManagedThreadsAtom = Atom.family((botId: BotId) =>
  Atom.make((get) => {
    const environmentId = get(primaryEnvironmentIdAtom);
    if (environmentId === null || !get(botsSupportedAtom)) return emptyResult({ threadIds: [] });
    const input: BotThreadsListInput = { botId };
    return get(botEnvironment.managedThreads({ environmentId, input }));
  }).pipe(Atom.withLabel(`web-bot-managed-threads:${botId}`)),
);

export const botConnectedAppsCatalogAtom = Atom.make((get) => {
  const environmentId = get(primaryEnvironmentIdAtom);
  if (environmentId === null || !get(botsSupportedAtom)) return emptyResult({ apps: [] });
  return get(botEnvironment.connectedAppsCatalog({ environmentId, input: {} }));
}).pipe(Atom.withLabel("web-bot-connected-apps-catalog"));

const EMPTY_BOT_SETTINGS: BotSettingsResult = { settings: { defaultModelSelection: null } };
const botSettingsAtom = Atom.make((get) => {
  const environmentId = get(primaryEnvironmentIdAtom);
  if (environmentId === null || !get(botsSupportedAtom)) return emptyResult(EMPTY_BOT_SETTINGS);
  return get(botEnvironment.settings({ environmentId, input: {} }));
}).pipe(Atom.withLabel("web-bot-settings"));

/** The default model for every bot without its own, or null while unset or loading. */
export const botsDefaultModelSelectionAtom = Atom.make((get) => {
  const result = get(botSettingsAtom);
  return result._tag === "Success" ? result.value.settings.defaultModelSelection : null;
}).pipe(Atom.withLabel("web-bots-default-model-selection"));

/** Whether bot settings have arrived, so a null default model means none is set. */
export const botsSettingsLoadedAtom = Atom.make((get): boolean => {
  const result = get(botSettingsAtom);
  // A failed read that is being retried may still bring a default.
  return result._tag === "Success" || (result._tag === "Failure" && !result.waiting);
}).pipe(Atom.withLabel("web-bots-settings-loaded"));

/** Asks the server for bot settings again, for when a read never answered. */
export function refreshBotSettings(registry: AtomRegistry.AtomRegistry) {
  const environmentId = registry.get(primaryEnvironmentIdAtom);
  if (environmentId !== null) {
    registry.refresh(botEnvironment.settings({ environmentId, input: {} }));
  }
}

export type BotManageList = "memory" | "playbooks" | "handoffs" | "managedThreads";

/**
 * Re-reads a bot's Manage lists from the server. Refreshing the atoms above only re-runs their
 * read, which hands back the server query's cached copy while it still counts as fresh.
 */
export function refreshBotManageLists(
  registry: AtomRegistry.AtomRegistry,
  botId: BotId,
  lists: ReadonlyArray<BotManageList>,
) {
  const environmentId = registry.get(primaryEnvironmentIdAtom);
  if (environmentId === null) return;
  const queries: Record<BotManageList, Atom.Atom<unknown>> = {
    memory: botEnvironment.memory({ environmentId, input: { botId } }),
    playbooks: botEnvironment.playbooks({ environmentId, input: { botId } }),
    handoffs: botEnvironment.handoffs({ environmentId, input: { botId } }),
    managedThreads: botEnvironment.managedThreads({ environmentId, input: { botId } }),
  };
  for (const list of lists) registry.refresh(queries[list]);
}

export function useBotsSupported(): boolean {
  return useAtomValue(botsSupportedAtom);
}

function unavailable<A>() {
  return Promise.resolve(
    AsyncResult.failure<A, unknown>(Cause.fail(new Error("No primary environment is connected."))),
  );
}

function useBotCommand<W, A, E>(
  command: AtomCommand<{ environmentId: EnvironmentId; input: W }, A, E>,
) {
  const environmentId = usePrimaryEnvironmentId();
  const run = useAtomCommand(command, { reportFailure: false });
  return (input: W) => (environmentId === null ? unavailable<A>() : run({ environmentId, input }));
}

export function useCreateBot() {
  return useBotCommand<BotCreateInput, unknown, unknown>(botEnvironment.create);
}
export function useUpdateBot() {
  return useBotCommand<BotUpdateInput, unknown, unknown>(botEnvironment.update);
}
export function useUpdateBotSettings() {
  return useBotCommand<BotSettingsUpdateInput, BotSettingsResult, unknown>(
    botEnvironment.updateSettings,
  );
}
export function useEnsureBotMainThread() {
  return useBotCommand<{ botId: BotId }, BotEnsureMainThreadResult, unknown>(
    botEnvironment.ensureMainThread,
  );
}
export function useRespondToBotInbox() {
  return useBotCommand<BotInboxRespondInput, unknown, unknown>(botEnvironment.respondToInbox);
}
export function useDismissBotInbox() {
  return useBotCommand<{ botId: BotId; itemId: BotInboxItemId }, unknown, unknown>(
    botEnvironment.dismissInbox,
  );
}
export function useLaunchBotThread() {
  return useBotCommand<BotThreadsLaunchInput, unknown, unknown>(botEnvironment.launchThread);
}
export function useCreateBotHandoff() {
  return useBotCommand<BotHandoffCreateInput, BotHandoffMutationResult, unknown>(
    botEnvironment.createHandoff,
  );
}
export function useWriteBotMemoryFile() {
  return useBotCommand<BotMemoryWriteInput, unknown, unknown>(botEnvironment.writeMemoryFile);
}
export function useSaveBotPlaybook() {
  return useBotCommand<BotPlaybookSaveInput, unknown, unknown>(botEnvironment.savePlaybook);
}
export function useConfigureBotConnectedApp() {
  return useBotCommand<BotConnectedAppConfigureInput, BotConnectedAppConfigureResult, unknown>(
    botEnvironment.configureConnectedApp,
  );
}
export function useStartBotWorkflow() {
  return useBotCommand<BotWorkflowStartInput, BotWorkflowStartResult, unknown>(
    botEnvironment.workflowStart,
  );
}
export function useStopBotWorkflow() {
  return useBotCommand<BotWorkflowStopInput, BotWorkflowStopResult, unknown>(
    botEnvironment.workflowStop,
  );
}
export function useUpsertBotScheduledTask() {
  return useBotCommand<ScheduledTaskUpsertInput, unknown, unknown>(
    serverEnvironment.upsertScheduledTask,
  );
}
export function useToggleBotScheduledTask() {
  return useBotCommand<ScheduledTaskSetEnabledInput, unknown, unknown>(
    serverEnvironment.setScheduledTaskEnabled,
  );
}
export function useRunBotScheduledTaskNow() {
  return useBotCommand<ScheduledTaskRunNowInput, unknown, unknown>(
    serverEnvironment.runScheduledTaskNow,
  );
}
export function useDeleteBotScheduledTask() {
  return useBotCommand<ScheduledTaskDeleteInput, unknown, unknown>(
    serverEnvironment.deleteScheduledTask,
  );
}

function botProfileBaseName(botName: string): string {
  const trimmed = botName.trim().replace(/\s+/g, " ");
  return (trimmed.length === 0 ? "Bot" : trimmed).slice(0, 42);
}

/**
 * Creates a persistent profile in client settings. The app-wide BrowserProfileReporter
 * observes the settings write and reports the profile to every operable server-browser host.
 */
export function useCreateBrowserProfileForBot() {
  const updatePrimarySettings = useUpdatePrimarySettings();
  return async (botName: string): Promise<BrowserProfile | null> => {
    await ensureClientSettingsHydrated();
    let created: BrowserProfile | null = null;
    const settings = await persistClientSettingsUpdate((current) => {
      if (current.browserProfiles.length >= BROWSER_PROFILE_MAX_COUNT) return current;
      const taken = new Set(resolveBrowserProfiles(current.browserProfiles).map((p) => p.name));
      const base = botProfileBaseName(botName);
      let name = base;
      for (let index = 2; taken.has(name); index += 1) name = `${base} ${index}`;
      created = {
        id: `bot-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
        name,
        kind: "persistent" as const,
      };
      return { ...current, browserProfiles: [...current.browserProfiles, created] };
    });
    const profile =
      created ??
      settings.browserProfiles.find(
        (candidate) => candidate.name === botProfileBaseName(botName),
      ) ??
      null;
    if (profile !== null) {
      // Keep the primary-settings write path in the loop; the patch is idempotent here and
      // preserves the same persistence/reporting behavior as other browser profile edits.
      updatePrimarySettings({ browserProfiles: settings.browserProfiles });
    }
    return profile;
  };
}
