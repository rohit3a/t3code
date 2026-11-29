import * as NodeEvents from "node:events";
import * as NodeVM from "node:vm";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Playwright download mocks perform real file operations outside the Effect runtime.
import * as NodeFSP from "node:fs/promises";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import {
  EnvironmentId,
  PreviewTabId,
  ProviderInstanceId,
  ThreadId,
  type PreviewAutomationConsoleLogsResult,
  type PreviewAutomationDownloadsResult,
  type PreviewAutomationNetworkLogsResult,
  type PreviewAutomationProfileDeleteResult,
  type PreviewAutomationProfileMutationResult,
  type PreviewAutomationStatus,
  type PreviewAutomationWorkflowResult,
  type PreviewAutomationWorkflowStartResult,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import type { BrowserContext, Page } from "playwright-core";
import { beforeEach, expect, vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Broker from "../mcp/PreviewAutomationBroker.ts";
import * as DesktopChannel from "../preview/DesktopBrowserChannel.ts";
import * as Manager from "../preview/Manager.ts";
import * as PreviewAgentActivity from "../preview/PreviewAgentActivity.ts";
import * as ServerBrowser from "../preview/ServerBrowser.ts";
import * as PreviewBrowser from "../preview/PreviewBrowser.ts";

vi.mock("../preview/ServerBrowserContexts.ts", () => ({
  presentAsChrome: async () => {},
  ServerBrowserContexts: class {
    private readonly onClose: ((context: BrowserContext) => void) | undefined;
    constructor(options: { onContextClose?: (context: BrowserContext) => void }) {
      this.onClose = options.onContextClose;
    }
    async contextFor(profileId: string, isolationKey?: string) {
      contextRequests.push({ profileId, isolated: isolationKey !== undefined });
      contextIsolationKeys.push(isolationKey ?? null);
      const context = makeContext(this.onClose);
      contexts.push(context);
      return context as unknown as BrowserContext;
    }
    async clearProfile(profileId: string) {
      clearedProfiles.push(profileId);
    }
    async close() {
      for (const context of contexts) await context.close();
    }
  },
}));

function makeSession() {
  const events = new NodeEvents.EventEmitter();
  return {
    on: vi.fn((name: string, callback: (...args: unknown[]) => void) => events.on(name, callback)),
    off: vi.fn((name: string, callback: (...args: unknown[]) => void) =>
      events.off(name, callback),
    ),
    emit: (name: string, ...args: unknown[]) => events.emit(name, ...args),
    emitAsync: (name: string, ...args: unknown[]) =>
      Promise.all(events.listeners(name).map((listener) => listener(...args))),
    detach: vi.fn(async () => {}),
    send: vi.fn(async (method: string, input?: unknown): Promise<Record<string, unknown>> => {
      if (method === "Page.getNavigationHistory") return { currentIndex: 0, entries: [{}] };
      if (method === "Page.getLayoutMetrics") return { cssVisualViewport: { pageX: 0, pageY: 0 } };
      if (method === "Page.captureScreenshot") return { data: "ZnJhbWU=" };
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
      if (method === "Page.createIsolatedWorld") {
        const worldContexts: Record<string, number> = {
          "t3-preview-viewport": 9,
          "t3-preview-title": 11,
          "t3-preview": 1,
          "t3-preview-workflow": 13,
        };
        return {
          executionContextId: worldContexts[(input as { worldName: string }).worldName] ?? 7,
        };
      }
      // A title watch settles only when the document's title changes.
      if (method === "Runtime.evaluate" && (input as { contextId?: number }).contextId === 11)
        return new Promise(() => {});
      if (method === "Runtime.evaluate" && (input as { contextId?: number }).contextId === 1) {
        return { result: { value: [] } };
      }
      return { result: { value: "evaluated" } };
    }),
  };
}

function makeContext(onClose?: (context: BrowserContext) => void, initialUrl = "about:blank") {
  const events = new NodeEvents.EventEmitter();
  const sessions: ReturnType<typeof makeSession>[] = [];
  let url = initialUrl;
  let viewport: ReturnType<Page["viewportSize"]> = { width: 1280, height: 800 };
  let closed = false;
  let contextClosed = false;
  const page = {
    on: (name: string, callback: (...args: unknown[]) => void) => events.on(name, callback),
    once: (name: string, callback: (...args: unknown[]) => void) => events.once(name, callback),
    off: (name: string, callback: (...args: unknown[]) => void) => events.off(name, callback),
    emit: (name: string, ...args: unknown[]) => events.emit(name, ...args),
    emitAsync: (name: string, ...args: unknown[]) =>
      Promise.all(events.listeners(name).map((listener) => listener(...args))),
    setDefaultTimeout: vi.fn(),
    setDefaultNavigationTimeout: vi.fn(),
    context: () => context,
    mainFrame: () => page,
    frames: () => [page],
    url: () => url,
    commit: (next: string) => {
      url = next;
    },
    title: vi.fn(async () => "test page"),
    viewportSize: vi.fn(() => viewport),
    setViewportSize: vi.fn(async (size: typeof viewport) => {
      viewport = size;
    }),
    goto: vi.fn(async (next: string, _options?: { timeout?: number; waitUntil?: string }) => {
      url = next;
      events.emit("load");
    }),
    goBack: vi.fn(async () => {}),
    goForward: vi.fn(async () => {}),
    reload: vi.fn(async () => {}),
    emulateMedia: vi.fn(async () => {}),
    waitForLoadState: vi.fn(async (_state?: string, _options?: { timeout?: number }) => {}),
    evaluate: vi.fn(async () => ({
      url,
      title: "test page",
      loading: false,
      visibleText: "delete",
    })),
    ariaSnapshot: vi.fn(async () => '- button "delete" [ref=e1]'),
    locator: vi.fn((): unknown => {
      throw new Error("Unexpected locator action");
    }),
    isClosed: () => closed,
    close: vi.fn(async () => {
      if (closed) return;
      closed = true;
      events.emit("close");
    }),
  };
  const context = {
    page,
    sessions,
    newPage: async () => page as unknown as Page,
    grantPermissions: vi.fn(async () => {}),
    newCDPSession: async () => {
      const session = makeSession();
      sessions.push(session);
      return session;
    },
    close: vi.fn(async () => {
      if (contextClosed) return;
      contextClosed = true;
      await page.close();
      onClose?.(context as unknown as BrowserContext);
    }),
  };
  return context;
}

const contexts: ReturnType<typeof makeContext>[] = [];
const contextRequests: Array<{ profileId: string; isolated: boolean }> = [];
const contextIsolationKeys: Array<string | null> = [];
const clearedProfiles: Array<string> = [];

beforeEach(() => {
  contexts.length = 0;
  contextRequests.length = 0;
  contextIsolationKeys.length = 0;
  clearedProfiles.length = 0;
});

const testThread = {
  threadId: ThreadId.make("browser-test-thread"),
  providerSessionId: "agent-a",
  providerInstanceId: ProviderInstanceId.make("codex"),
};
const scope = {
  environmentId: EnvironmentId.make("browser-test-environment"),
  thread: testThread,
  client: undefined,
  requestNamespace: "browser-test",
  capabilities: new Set(["preview"] as const),
  issuedAt: 1,
};
const dependencies = Layer.mergeAll(
  Broker.layer,
  Manager.layer,
  Layer.succeed(ServerEnvironment.ServerEnvironment, {
    getEnvironmentId: Effect.succeed(scope.environmentId),
    getDescriptor: Effect.die("unused descriptor"),
  }),
  Layer.succeed(PreviewBrowser.PreviewBrowser, {
    executable: Effect.die("mock Chromium does not need an executable"),
    installed: Effect.die("mock Chromium does not need an executable"),
  }),
  DesktopChannel.layer,
  PreviewAgentActivity.layer,
).pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "r3-browser-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
const layer = ServerBrowser.layer.pipe(Layer.provideMerge(dependencies));
const ready = Effect.gen(function* () {
  const browser = yield* ServerBrowser.ServerBrowser;
  const broker = yield* Broker.PreviewAutomationBroker;
  yield* Effect.yieldNow;
  const opened = yield* broker.invoke<PreviewAutomationStatus>({
    scope,
    operation: "open",
    input: { reuseExistingTab: false, show: false },
  });
  const tabId = PreviewTabId.make(opened.tabId!);
  return { browser, broker, tabId };
});
const viewerInput = (tabId: string, canOperate: boolean) => ({
  threadId: scope.thread.threadId,
  tabId,
  canOperate,
  maxWidth: 1280,
  maxHeight: 800,
  quality: 70,
});
const basicChallenge = {
  requestId: "auth-1",
  frameId: "main",
  resourceType: "Document",
  request: { url: "http://localhost:18914/", method: "GET", headers: {} },
  authChallenge: {
    source: "Server",
    origin: "http://localhost:18914",
    scheme: "basic",
    realm: "test",
  },
};

it.effect.each([
  { operation: "back", method: "goBack", input: {} },
  { operation: "forward", method: "goForward", input: {} },
  { operation: "reload", method: "reload", input: {} },
] as const)(
  "an HTTP Basic challenge during $operation asks for credentials and sends them to Chromium",
  ({ operation, method, input }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { broker, browser, tabId } = yield* ready;
        const page = contexts[0]!.page;
        const session = contexts[0]!.sessions[0]!;
        // Without handleAuthRequests, Chromium renders the 401 body and never asks.
        expect(session.send).toHaveBeenCalledWith(
          "Fetch.enable",
          expect.objectContaining({ handleAuthRequests: true }),
        );
        const signedIn = Promise.withResolvers<void>();
        yield* Effect.addFinalizer(() => Effect.sync(() => signedIn.resolve()));
        // Chromium holds the navigation until the challenge is answered.
        page[method].mockImplementationOnce(async () => {
          session.emit("Fetch.authRequired", basicChallenge);
          await signedIn.promise;
        });
        yield* broker.invoke({
          scope,
          tabId,
          operation,
          input,
        });
        const pending = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          tabId,
          operation: "status",
          input: {},
        });
        expect(pending.dialog).toMatchObject({
          type: "auth",
          message: "http://localhost:18914 asks you to sign in. It says: test",
        });
        const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
        yield* viewer.input({ type: "takeControl" });
        expect(pending.dialog?.authChallengeId).toBeTypeOf("string");
        yield* viewer.input({ type: "dialog", accept: false, authChallengeId: "stale" });
        expect(session.send).not.toHaveBeenCalledWith("Fetch.continueWithAuth", expect.anything());
        yield* viewer.input({
          type: "dialog",
          accept: true,
          authChallengeId: pending.dialog?.authChallengeId,
          username: "tester",
          password: "hunter2",
        });
        expect(session.send).toHaveBeenCalledWith("Fetch.continueWithAuth", {
          requestId: "auth-1",
          authChallengeResponse: {
            response: "ProvideCredentials",
            username: "tester",
            password: "hunter2",
          },
        });
        expect(yield* Queue.clear(viewer.output)).toContainEqual(
          expect.objectContaining({ _tag: "control", dialog: null }),
        );
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect("server browser profiles support create, rename, delete, and built-in protection", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, broker } = yield* ready;
      const created = yield* broker.invoke<PreviewAutomationProfileMutationResult>({
        scope,
        operation: "profileCreate",
        input: { name: "  Agent Work  " },
      });
      expect(created.profile).toMatchObject({ name: "Agent Work" });
      expect(created.profile.id).toMatch(/^profile-/u);
      expect(created.profiles).toContainEqual({ id: created.profile.id, name: "Agent Work" });

      const renamed = yield* broker.invoke<PreviewAutomationProfileMutationResult>({
        scope,
        operation: "profileRename",
        input: { profileId: created.profile.id, name: "Renamed Work" },
      });
      expect(renamed.profile).toEqual({ id: created.profile.id, name: "Renamed Work" });

      const report = yield* browser.profileReporter;
      yield* report({
        profiles: [{ id: created.profile.id, name: "Client Copy", kind: "persistent" }],
        defaultProfileId: created.profile.id,
      });
      const afterReport = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "status",
        input: {},
      });
      expect(afterReport.profiles).toContainEqual({
        id: created.profile.id,
        name: "Renamed Work",
      });
      expect(afterReport.profiles).not.toContainEqual({
        id: created.profile.id,
        name: "Client Copy",
      });

      const builtInRenameError = yield* broker
        .invoke<PreviewAutomationProfileMutationResult>({
          scope,
          operation: "profileRename",
          input: { profileId: "default", name: "Renamed Default" },
        })
        .pipe(Effect.flip);
      expect(builtInRenameError.message).toContain("built-in browser profiles cannot be renamed");

      const builtInError = yield* broker
        .invoke<PreviewAutomationProfileDeleteResult>({
          scope,
          operation: "profileDelete",
          input: { profileId: "incognito" },
        })
        .pipe(Effect.flip);
      expect(builtInError.message).toContain("built-in browser profiles cannot be deleted");

      const deleted = yield* broker.invoke<PreviewAutomationProfileDeleteResult>({
        scope,
        operation: "profileDelete",
        input: { profileId: created.profile.id },
      });
      expect(deleted.deletedProfileId).toBe(created.profile.id);
      expect(deleted.defaultProfileId).toBe("default");
      expect(deleted.profiles).not.toContainEqual({
        id: created.profile.id,
        name: "Renamed Work",
      });
      expect(clearedProfiles).toEqual([created.profile.id]);

      // A later client report of the same id does not resurrect the deleted profile.
      yield* report({
        profiles: [{ id: created.profile.id, name: "Client Copy", kind: "persistent" }],
        defaultProfileId: created.profile.id,
      });
      const afterDeleteReport = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "status",
        input: {},
      });
      expect(afterDeleteReport.profiles?.some((profile) => profile.id === created.profile.id)).toBe(
        false,
      );
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("a server-created profile persists across a server restart", () =>
  Effect.gen(function* () {
    let profileId = "";
    yield* Effect.gen(function* () {
      const broker = yield* Broker.PreviewAutomationBroker;
      yield* ServerBrowser.ServerBrowser;
      yield* Effect.yieldNow;
      const created = yield* broker.invoke<PreviewAutomationProfileMutationResult>({
        scope,
        operation: "profileCreate",
        input: { name: "Restarted" },
      });
      profileId = created.profile.id;
    }).pipe(Effect.scoped, Effect.provide(Layer.fresh(ServerBrowser.layer)));

    yield* Effect.gen(function* () {
      const broker = yield* Broker.PreviewAutomationBroker;
      yield* ServerBrowser.ServerBrowser;
      yield* Effect.yieldNow;
      const opened = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "open",
        input: { reuseExistingTab: false, show: false, profileId },
      });
      expect(opened.profiles).toContainEqual({ id: profileId, name: "Restarted" });
    }).pipe(Effect.scoped, Effect.provide(Layer.fresh(ServerBrowser.layer)));
    expect(contextRequests).toEqual([{ profileId, isolated: false }]);
  }).pipe(Effect.provide(dependencies)),
);

it.effect(
  "ephemeral preview tabs are isolated from each other and reject persistent profiles",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { broker } = yield* ready;
        const first = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          operation: "open",
          input: { reuseExistingTab: false, show: false, ephemeral: true },
        });
        const second = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          operation: "open",
          input: { reuseExistingTab: false, show: false, ephemeral: true },
        });
        expect(first.tabId).not.toBe(second.tabId);
        expect(contextRequests.slice(-2)).toEqual([
          { profileId: "default", isolated: true },
          { profileId: "default", isolated: true },
        ]);
        const keys = contextIsolationKeys.slice(-2);
        expect(keys[0]).not.toBeNull();
        expect(keys[1]).not.toBeNull();
        expect(keys[0]).not.toBe(keys[1]);

        const rejected = yield* broker
          .invoke<PreviewAutomationStatus>({
            scope,
            operation: "open",
            input: {
              reuseExistingTab: false,
              show: false,
              ephemeral: true,
              profileId: "profile-work",
            },
          })
          .pipe(Effect.flip);
        expect(rejected.message).toContain("cannot target an existing tab or use a persistent");
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect("history operations reuse page navigation and hard reload bypasses the cache", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const { page } = contexts[0]!;
      yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "back",
        input: { readiness: "none" },
      });
      yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "forward",
        input: { readiness: "none" },
      });
      yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "reload",
        input: { readiness: "none" },
      });
      yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "reload",
        input: { readiness: "none", hardReload: true },
      });

      expect(page.goBack).toHaveBeenCalledTimes(1);
      expect(page.goForward).toHaveBeenCalledTimes(1);
      expect(page.reload).toHaveBeenCalledTimes(1);
      expect(
        contexts[0]!.sessions[0]!.send.mock.calls.some(
          ([method, input]) =>
            method === "Page.reload" &&
            (input as { ignoreCache?: boolean } | undefined)?.ignoreCache === true,
        ),
      ).toBe(true);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("consoleLogs filters, limits, and clears captured console entries", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const { page } = contexts[0]!;
      const message = (level: string, text: string) => ({
        type: () => level,
        text: () => text,
        args: () => [],
      });
      page.emit("console", message("info", "ordinary"));
      page.emit("console", message("error", "broken"));

      const errors = yield* broker.invoke<PreviewAutomationConsoleLogsResult>({
        scope,
        tabId,
        operation: "consoleLogs",
        input: { level: "error", since: "1970-01-01T00:00:00.000Z" },
      });
      expect(errors.consoleEntries).toHaveLength(1);
      expect(errors.consoleEntries[0]).toMatchObject({ level: "error", text: "broken" });

      const cleared = yield* broker.invoke<PreviewAutomationConsoleLogsResult>({
        scope,
        tabId,
        operation: "consoleLogs",
        input: { clear: true, limit: 1 },
      });
      expect(cleared.consoleEntries).toHaveLength(1);
      const empty = yield* broker.invoke<PreviewAutomationConsoleLogsResult>({
        scope,
        tabId,
        operation: "consoleLogs",
        input: {},
      });
      expect(empty.consoleEntries).toEqual([]);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("networkLogs redacts secrets, previews textual bodies, filters, and clears", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const { page } = contexts[0]!;
      const request = {
        url: () => "https://example.com/api",
        method: () => "POST",
        headers: () => ({
          authorization: "Bearer secret",
          cookie: "session=secret",
          "x-trace": "trace",
        }),
      };
      page.emit("request", request);
      yield* Effect.promise(() =>
        page.emitAsync("response", {
          url: () => "https://example.com/api",
          request: () => request,
          status: () => 200,
          headers: () => ({
            "content-type": "application/json",
            "set-cookie": "session=secret",
          }),
          body: async () => Buffer.from(JSON.stringify({ ok: true })),
        }),
      );
      const failedRequest = {
        url: () => "https://example.com/missing",
        method: () => "GET",
        headers: () => ({}),
        failure: () => ({ errorText: "net::ERR_FAILED" }),
        isNavigationRequest: () => false,
        frame: () => page,
      };
      page.emit("request", failedRequest);
      page.emit("requestfailed", failedRequest);

      const logs = yield* broker.invoke<PreviewAutomationNetworkLogsResult>({
        scope,
        tabId,
        operation: "networkLogs",
        input: { urlIncludes: "/api", method: "post", statusMin: 200, statusMax: 299 },
      });
      expect(logs.networkEntries).toHaveLength(1);
      expect(logs.networkEntries[0]).toMatchObject({
        method: "POST",
        status: 200,
        responseBodyPreview: '{"ok":true}',
      });
      expect(logs.networkEntries[0]?.requestHeaders).toMatchObject({
        authorization: "<REDACTED>",
        cookie: "<REDACTED>",
        "x-trace": "trace",
      });
      expect(logs.networkEntries[0]?.responseHeaders?.["set-cookie"]).toBe("<REDACTED>");
      expect(logs.networkEntries[0]?.durationMs).toBeTypeOf("number");

      const failures = yield* broker.invoke<PreviewAutomationNetworkLogsResult>({
        scope,
        tabId,
        operation: "networkLogs",
        input: { failedOnly: true },
      });
      expect(failures.networkEntries).toHaveLength(1);
      expect(failures.networkEntries[0]).toMatchObject({
        url: "https://example.com/missing",
        failed: true,
      });

      const beforeClear = yield* broker.invoke<PreviewAutomationNetworkLogsResult>({
        scope,
        tabId,
        operation: "networkLogs",
        input: { clear: true },
      });
      expect(beforeClear.networkEntries.length).toBeGreaterThan(0);
      const afterClear = yield* broker.invoke<PreviewAutomationNetworkLogsResult>({
        scope,
        tabId,
        operation: "networkLogs",
        input: {},
      });
      expect(afterClear.networkEntries).toEqual([]);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("downloads returns captured downloads and clear empties the list", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const { page } = contexts[0]!;
      const saved = Promise.withResolvers<void>();
      page.emit("download", {
        failure: async () => null,
        delete: async () => saved.resolve(),
        saveAs: async (path: string) => {
          await NodeFSP.writeFile(path, "a,b");
        },
        suggestedFilename: () => "report.csv",
        url: () => "https://example.com/report.csv",
      });
      yield* Effect.promise(() => saved.promise);

      const result = yield* broker.invoke<PreviewAutomationDownloadsResult>({
        scope,
        tabId,
        operation: "downloads",
        input: {},
      });
      expect(result.downloads).toHaveLength(1);
      expect(result.downloads[0]).toMatchObject({
        fileName: "report.csv",
        sizeBytes: 3,
        url: "https://example.com/report.csv",
      });
      const cleared = yield* broker.invoke<PreviewAutomationDownloadsResult>({
        scope,
        tabId,
        operation: "downloads",
        input: { clear: true },
      });
      expect(cleared.downloads).toHaveLength(1);
      const empty = yield* broker.invoke<PreviewAutomationDownloadsResult>({
        scope,
        tabId,
        operation: "downloads",
        input: {},
      });
      expect(empty.downloads).toEqual([]);
    }),
  ).pipe(Effect.provide(layer)),
);

interface WorkflowFakeElement {
  readonly nodeType: 1;
  readonly tagName: string;
  id: string;
  className: string;
  innerText: string;
  textContent: string;
  value: string;
  checked: boolean;
  labels: Array<WorkflowFakeElement>;
  readonly ownerDocument: WorkflowFakeDocument;
  parentElement: WorkflowFakeElement | null;
  readonly children: Array<WorkflowFakeElement>;
  readonly isContentEditable: boolean;
  hasAttribute(name: string): boolean;
  getAttribute(name: string): string | null;
  closest(): WorkflowFakeElement;
}

interface WorkflowFakeDocument {
  readonly elements: Array<WorkflowFakeElement>;
  getElementById(id: string): WorkflowFakeElement | null;
  querySelector(selector: string): WorkflowFakeElement | null;
  querySelectorAll(): Array<WorkflowFakeElement>;
}

interface WorkflowHarnessStep {
  readonly action?: string;
  readonly event?: string;
  readonly url?: string;
  readonly role?: string;
  readonly ariaLabel?: string;
  readonly placeholder?: string;
  readonly dataTestId?: string;
  readonly selector?: string;
  readonly value?: string;
  readonly checked?: boolean;
}

const workflowFakeDocument = () => {
  const document: WorkflowFakeDocument = {
    elements: [],
    getElementById: (id) => document.elements.find((element) => element.id === id) ?? null,
    querySelector: (selector) => {
      const labelFor = /^label\[for="([^"]+)"\]$/.exec(selector)?.[1];
      if (labelFor === undefined) return null;
      return (
        document.elements.find(
          (element) => element.tagName === "LABEL" && element.getAttribute("for") === labelFor,
        ) ?? null
      );
    },
    querySelectorAll: () => [],
  };
  return document;
};

const workflowFakeElement = (
  document: WorkflowFakeDocument,
  input: {
    readonly tagName: string;
    readonly id?: string;
    readonly className?: string;
    readonly attributes?: Record<string, string>;
    readonly innerText?: string;
    readonly textContent?: string;
    readonly value?: string;
    readonly checked?: boolean;
    readonly labels?: Array<WorkflowFakeElement>;
    readonly parent?: WorkflowFakeElement;
    readonly isContentEditable?: boolean;
  },
) => {
  const attributes: Record<string, string> = {
    ...(input.id === undefined ? {} : { id: input.id }),
    ...input.attributes,
  };
  let element: WorkflowFakeElement;
  element = {
    nodeType: 1,
    tagName: input.tagName.toUpperCase(),
    id: input.id ?? "",
    className: input.className ?? "",
    innerText: input.innerText ?? "",
    textContent: input.textContent ?? input.innerText ?? "",
    value: input.value ?? "",
    checked: input.checked ?? false,
    labels: input.labels ?? [],
    ownerDocument: document,
    parentElement: input.parent ?? null,
    children: [],
    isContentEditable: input.isContentEditable ?? false,
    hasAttribute: (name) => attributes[name] !== undefined,
    getAttribute: (name) => attributes[name] ?? null,
    closest: () => element,
  };
  input.parent?.children.push(element);
  document.elements.push(element);
  return element;
};

const workflowRecorderDetails = (cdp: ReturnType<typeof makeSession>) => {
  const bindingCall = cdp.send.mock.calls.find(([method]) => method === "Runtime.addBinding");
  if (!bindingCall) throw new Error("workflow binding was not registered");
  const bindingName = (bindingCall[1] as { name: string }).name;
  const scriptCall = cdp.send.mock.calls.find(
    ([method, input]) =>
      method === "Page.addScriptToEvaluateOnNewDocument" &&
      typeof (input as { source?: unknown }).source === "string" &&
      (input as { source: string }).source.includes("__t3WorkflowRecorder"),
  );
  if (!scriptCall) throw new Error("workflow script was not installed");
  const source = (scriptCall[1] as { source: string }).source;
  const token = /const token = "([^"]+)"/u.exec(source)?.[1];
  if (!token) throw new Error("workflow token was not embedded");
  return { bindingName, source, token };
};

const startMockWorkflow = (startUrl?: string) =>
  Effect.gen(function* () {
    const { broker, tabId } = yield* ready;
    const { page } = contexts[0]!;
    if (startUrl !== undefined) page.commit(startUrl);
    const started = yield* broker.invoke<PreviewAutomationWorkflowStartResult>({
      scope,
      tabId,
      operation: "workflowStart",
      input: {},
    });
    expect(started).toMatchObject({ tabId, recording: true });
    const cdp = contexts[0]!.sessions[0]!;
    return { broker, tabId, page, cdp, ...workflowRecorderDetails(cdp) };
  });

const workflowRecorderHarness = (source: string, bindingName: string) => {
  const emitted: Array<{ token: string; step: WorkflowHarnessStep }> = [];
  const listeners = new Map<string, (event: { target?: unknown }) => void>();
  const location = { href: "https://spa.test/start" };
  const navigateTo = (url: string | URL | null | undefined) => {
    if (url === null || url === undefined) return;
    const value = String(url);
    location.href = value.startsWith("https://") ? value : `https://spa.test${value}`;
  };
  const history = {
    pushState: (_state: unknown, _unused: unknown, url?: string | URL | null) => navigateTo(url),
    replaceState: (_state: unknown, _unused: unknown, url?: string | URL | null) => navigateTo(url),
  };
  const sandbox: Record<string, unknown> = {
    location,
    history,
    CSS: { escape: (value: string) => value },
    addEventListener: (type: string, listener: (event: { target?: unknown }) => void) => {
      listeners.set(type, listener);
    },
    removeEventListener: (type: string) => {
      listeners.delete(type);
    },
    setTimeout,
    clearTimeout,
    [bindingName]: (payload: string) =>
      emitted.push(JSON.parse(payload) as { token: string; step: WorkflowHarnessStep }),
  };
  const recorderContext = NodeVM.createContext(sandbox);
  NodeVM.runInContext(source, recorderContext);
  return {
    emitted,
    history,
    location,
    fire: (type: string, target?: unknown) => listeners.get(type)?.({ target }),
    navigateThenFire: (type: "popstate" | "hashchange", url: string) => {
      location.href = url;
      listeners.get(type)?.({});
    },
    teardown: () =>
      (sandbox.__t3WorkflowRecorder as { teardown: () => void } | undefined)?.teardown(),
  };
};

it.effect("workflow recorder prioritizes resilient spa locators", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { source, bindingName } = yield* startMockWorkflow();
      const harness = workflowRecorderHarness(source, bindingName);
      const document = workflowFakeDocument();
      const click = (input: Parameters<typeof workflowFakeElement>[1]) =>
        harness.fire("click", workflowFakeElement(document, input));

      click({
        tagName: "button",
        attributes: { "data-testid": "save-button", "aria-label": "Ignored label" },
        innerText: "Visible label",
      });
      click({ tagName: "button", attributes: { "data-test-id": "dash-test" }, innerText: "Dash" });
      click({ tagName: "button", attributes: { "data-cy": "cy-save" }, innerText: "Cypress" });
      click({
        tagName: "button",
        attributes: { "aria-label": "Explicit save" },
        innerText: "Visible",
      });
      click({ tagName: "button", innerText: " Visible   save " });
      click({ tagName: "input", attributes: { name: "email", type: "email" } });
      click({ tagName: "input", attributes: { placeholder: "Search projects", type: "search" } });
      click({
        tagName: "div",
        className:
          "composer-actions flex-row text-white pointer-events-none items-center px-4 save_button__abc123",
        attributes: { role: "button", tabindex: "0" },
      });
      const longText = `Save ${"x".repeat(100)}`;
      click({ tagName: "button", innerText: longText });
      click({
        tagName: "div",
        id: "f47ac10b-58cc-4372-a567-0e02b2c3d479",
        attributes: { role: "button", tabindex: "0" },
      });

      const selectors = harness.emitted.map(({ step }) => step.selector);
      expect(selectors).toEqual([
        '[data-testid="save-button"]',
        '[data-test-id="dash-test"]',
        '[data-cy="cy-save"]',
        'role=button[name="Explicit save"]',
        'role=button[name="Visible save"]',
        'input[name="email"]',
        'input[placeholder="Search projects"]',
        "div.composer-actions",
        `role=button[name="${longText.slice(0, 80)}"]`,
        "div",
      ]);
      expect(selectors[7]).not.toContain("save_button__abc123");
      expect(selectors[7]).not.toContain("flex");
      expect(selectors[7]).not.toContain("px-4");
      expect(selectors[7]).not.toContain("flex-row");
      expect(selectors[7]).not.toContain("text-white");
      expect(selectors[7]).not.toContain("pointer-events-none");
      expect(selectors[9]).not.toContain("f47ac10b");
      harness.teardown();
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("workflow recorder extracts accessible names from spa labelling patterns", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { source, bindingName } = yield* startMockWorkflow();
      const harness = workflowRecorderHarness(source, bindingName);
      const document = workflowFakeDocument();
      workflowFakeElement(document, {
        tagName: "label",
        attributes: { for: "email-field" },
        innerText: "Email address",
      });
      const labelledById = workflowFakeElement(document, {
        tagName: "span",
        id: "name-copy",
        innerText: "Display name",
      });
      const targets = [
        workflowFakeElement(document, { tagName: "input", id: "email-field" }),
        workflowFakeElement(document, {
          tagName: "input",
          attributes: { "aria-labelledby": labelledById.id },
        }),
        workflowFakeElement(document, {
          tagName: "input",
          attributes: { "aria-label": "Explicit API label" },
        }),
        workflowFakeElement(document, {
          tagName: "input",
          attributes: { placeholder: "you@example.com" },
        }),
        workflowFakeElement(document, { tagName: "input", attributes: { title: "Field title" } }),
        workflowFakeElement(document, { tagName: "button", innerText: "Visible text" }),
      ];
      for (const target of targets) harness.fire("click", target);

      expect(harness.emitted.map(({ step }) => step.ariaLabel)).toEqual([
        "Email address",
        "Display name",
        "Explicit API label",
        "you@example.com",
        "Field title",
        "Visible text",
      ]);
      harness.teardown();
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("workflow recorder redacts password otp api-key token and card secrets", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { source, bindingName } = yield* startMockWorkflow();
      const harness = workflowRecorderHarness(source, bindingName);
      const document = workflowFakeDocument();
      const cases: ReadonlyArray<{ attributes: Record<string, string>; secret: string }> = [
        { attributes: { type: "password" }, secret: "correct horse battery staple" },
        {
          attributes: { type: "text", autocomplete: "section-login current-password" },
          secret: "current-password-value",
        },
        {
          attributes: { type: "text", autocomplete: "new-password" },
          secret: "new-password-value",
        },
        { attributes: { type: "text", autocomplete: "one-time-code" }, secret: "otp-123456" },
        { attributes: { type: "text", autocomplete: "cc-number" }, secret: "4242424242424242" },
        { attributes: { type: "text", autocomplete: "cc-csc" }, secret: "csc-123" },
        { attributes: { type: "text", name: "api_key" }, secret: "sk-live-secret" },
        { attributes: { type: "text", id: "login_otp" }, secret: "otp-987654" },
        { attributes: { type: "text", name: "passcode" }, secret: "passcode-value" },
        { attributes: { type: "text", name: "user_secret" }, secret: "secret-value" },
        { attributes: { type: "text", name: "auth_token" }, secret: "token-value" },
        { attributes: { type: "text", "aria-label": "One time code" }, secret: "otp-654321" },
        { attributes: { type: "text", name: "cc-number" }, secret: "5555555555554444" },
        { attributes: { type: "text", "aria-label": "CVV" }, secret: "cvv-456" },
      ];
      // Letters keep a secret from matching by chance inside a random token or a timestamp.
      for (const { attributes, secret } of cases) {
        const field = workflowFakeElement(document, { tagName: "input", attributes });
        field.value = secret;
        harness.fire("change", field);
      }

      expect(harness.emitted).toHaveLength(cases.length);
      expect(harness.emitted.map(({ step }) => step.value)).toEqual(
        cases.map(() => "<REDACTED_PASSWORD>"),
      );
      const serialized = JSON.stringify(harness.emitted);
      for (const { secret } of cases) expect(serialized).not.toContain(secret);
      harness.teardown();
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("workflow recorder coalesces repeated edits into one final input step", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { source, bindingName } = yield* startMockWorkflow();
      const harness = workflowRecorderHarness(source, bindingName);
      const document = workflowFakeDocument();
      const field = workflowFakeElement(document, {
        tagName: "input",
        attributes: { name: "email", type: "email" },
      });

      for (const value of ["h", "he", "hel", "hello", "hello@example.com"]) {
        field.value = value;
        harness.fire("input", field);
      }
      harness.fire("change", field);

      expect(harness.emitted).toHaveLength(1);
      expect(harness.emitted[0]?.step).toMatchObject({
        action: "input",
        event: "change",
        selector: 'input[name="email"]',
        value: "hello@example.com",
      });
      harness.teardown();
      expect(harness.emitted).toHaveLength(1);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect(
  "workflow recorder captures spa pushState popstate and hashchange without duplicates",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { source, bindingName } = yield* startMockWorkflow();
        const harness = workflowRecorderHarness(source, bindingName);

        harness.history.pushState(null, "", "/inbox");
        harness.history.pushState(null, "", "/inbox");
        harness.history.replaceState(null, "", "/inbox#details");
        harness.navigateThenFire("popstate", "https://spa.test/start");
        harness.navigateThenFire("hashchange", "https://spa.test/start#details");
        harness.navigateThenFire("hashchange", "https://spa.test/start#details");

        expect(
          harness.emitted
            .filter(({ step }) => step.action === "navigate")
            .map(({ step }) => step.url),
        ).toEqual([
          "https://spa.test/inbox",
          "https://spa.test/inbox#details",
          "https://spa.test/start",
          "https://spa.test/start#details",
        ]);
        harness.teardown();
        harness.history.pushState(null, "", "/after-teardown");
        expect(harness.emitted.filter(({ step }) => step.action === "navigate")).toHaveLength(4);
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect(
  "workflow recording deduplicates navigations coalesces inputs redacts secrets and formats markdown",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const startUrl = "https://spa.test/start";
        const { broker, tabId, page, cdp, bindingName, token } = yield* startMockWorkflow(startUrl);
        const emitStep = (step: Record<string, unknown>) =>
          Effect.promise(() =>
            cdp.emitAsync("Runtime.bindingCalled", {
              name: bindingName,
              payload: JSON.stringify({ token, step }),
            }),
          );
        const timestamp = "2026-01-01T00:00:00.000Z";
        for (const [event, value] of [
          ["input", "h"],
          ["input", "hello"],
          ["change", "hello@example.com"],
        ] as const) {
          yield* emitStep({
            action: "input",
            event,
            url: startUrl,
            timestamp,
            ariaLabel: "Email",
            selector: 'input[name="email"]',
            value,
          });
        }
        yield* emitStep({
          action: "input",
          event: "change",
          url: startUrl,
          timestamp,
          ariaLabel: "Password",
          selector: 'input[type="password"]',
          value: "correct horse battery staple",
        });

        yield* Effect.promise(() => page.emitAsync("framenavigated", page));
        page.commit("https://spa.test/inbox");
        yield* Effect.promise(() => page.emitAsync("framenavigated", page));
        yield* Effect.promise(() => page.emitAsync("framenavigated", page));
        page.commit(startUrl);
        yield* Effect.promise(() => page.emitAsync("framenavigated", page));

        const stopped = yield* broker.invoke<PreviewAutomationWorkflowResult>({
          scope,
          tabId,
          operation: "workflowStop",
          input: {},
        });
        expect(stopped.steps).toHaveLength(4);
        expect(stopped.steps[0]).toMatchObject({
          action: "input",
          event: "change",
          ariaLabel: "Email",
          selector: 'input[name="email"]',
          value: "hello@example.com",
        });
        expect(stopped.steps[1]).toMatchObject({
          action: "input",
          ariaLabel: "Password",
          value: "<REDACTED_PASSWORD>",
        });
        expect(stopped.steps.slice(2)).toEqual([
          expect.objectContaining({ action: "navigate", url: "https://spa.test/inbox" }),
          expect.objectContaining({ action: "navigate", url: startUrl }),
        ]);
        expect(JSON.stringify(stopped)).not.toContain("correct horse battery staple");
        expect(stopped.markdown).toContain("# Browser workflow");
        expect(stopped.markdown).toContain(`- Start URL: \`${startUrl}\``);
        expect(stopped.markdown).toContain("- Steps recorded: 4");
        expect(stopped.markdown).toContain(
          "Run each step with `preview_act`, except Navigate steps with `preview_navigate`; pause and ask the user if `<REDACTED_PASSWORD>`, login, or 2FA is encountered.",
        );
        expect(stopped.markdown).toContain(
          '1. Type `hello@example.com` in `Email` (locator: `input[name="email"]`)',
        );
        expect(stopped.markdown).toContain(
          '2. Type `<REDACTED_PASSWORD>` in `Password` (locator: `input[type="password"]`)',
        );
        expect(stopped.markdown).toContain("3. Navigate to `https://spa.test/inbox`");
        expect(cdp.send.mock.calls.some(([method]) => method === "Runtime.removeBinding")).toBe(
          true,
        );

        const inactive = yield* broker
          .invoke<PreviewAutomationWorkflowResult>({
            scope,
            tabId,
            operation: "workflowStop",
            input: {},
          })
          .pipe(Effect.flip);
        expect(inactive.message).toContain("No Show Me recording is active");
      }),
    ).pipe(Effect.provide(layer)),
);
