import * as NodeFSPromises from "node:fs/promises";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { beforeAll, afterAll, describe, expect, it, vi } from "vitest";
import { runBoundary, startBoundary } from "@mcode/shared/effect";

const previewTest = vi.hoisted(() => {
  type IpcHandler = (...args: unknown[]) => unknown;
  const handlers = new Map<string, IpcHandler>();
  const ipcMain = {
    handle: vi.fn((channel: string, handler: IpcHandler) => {
      handlers.set(channel, handler);
    }),
    on: vi.fn(),
  };
  const previewSession = {
    webRequest: { onCompleted: vi.fn() },
    setPermissionCheckHandler: vi.fn(),
    setPermissionRequestHandler: vi.fn(),
    on: vi.fn(),
    clearStorageData: vi.fn(async () => undefined),
    clearCache: vi.fn(async () => undefined),
  };
  const browserWindowFromWebContents = vi.fn();
  const electronWebContents = {
    getAllWebContents: vi.fn((): object[] => []),
  };
  return {
    handlers,
    ipcMain,
    previewSession,
    session: { fromPartition: vi.fn(() => previewSession) },
    BrowserWindow: { fromWebContents: browserWindowFromWebContents },
    webContents: electronWebContents,
    app: { getPath: vi.fn(() => profileTestRoot), on: vi.fn() },
    shell: { openExternal: vi.fn() },
    nativeImage: { createFromBuffer: vi.fn() },
    browserWindowFromWebContents,
    electronWebContents,
  };
});

vi.mock("electron", () => ({
  ipcMain: previewTest.ipcMain,
  session: previewTest.session,
  BrowserWindow: previewTest.BrowserWindow,
  webContents: previewTest.webContents,
  app: previewTest.app,
  shell: previewTest.shell,
  nativeImage: previewTest.nativeImage,
}));

import {
  browserProfiles,
  disposePreviewForWindow,
  hardenPreviewWebviewAttachment,
  registerPreviewBrowserHandlers,
  resolveMcodeWorkspacePreviewUrl,
  resolvePreviewGuestPreloadPath,
} from "../index.js";
import { getSession, sessions } from "../state/window-session.js";

const profileTestRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-feature-profiles-"));

describe("Preview feature public interface", () => {
  beforeAll(() => {
    vi.useFakeTimers();
    registerPreviewBrowserHandlers("linux", { run: runBoundary, start: startBoundary });
    browserProfiles.sessionForWorkspace("11111111-1111-4111-8111-111111111111");
  });

  afterAll(() => {
    vi.useRealTimers();
    NodeFS.rmSync(profileTestRoot, { recursive: true, force: true });
  });

  it("registers every Preview IPC capability, including performance counters", () => {
    const expectedChannels = [
      "preview:certificate.state",
      "preview:certificate.proceed",
      "preview:certificate.revoke",
      "preview:profiles.remove",
      "preview:profiles.reconcile",
      "preview:history.list",
      "preview:history.remove",
      "preview:sync",
      "preview:resolve-navigation",
      "preview:navigate",
      "preview:go-back",
      "preview:go-forward",
      "preview:reload",
      "preview:force-reload",
      "preview:clear-cookies",
      "preview:clear-cache",
      "preview:get-zoom",
      "preview:set-zoom",
      "preview:open-external",
      "preview:get-navigation-state",
      "preview:capture-picture-reference",
      "preview:capture-annotation-snapshot",
      "preview:cancel-capture",
      "preview:capture-picture-element-pick",
      "preview:release-browser-capture-spill",
      "preview:tabs.list",
      "preview:tabs.open",
      "preview:tabs.activate",
      "preview:tabs.updateChrome",
      "preview:tabs.close",
      "preview:tabs.closeScope",
      "preview.surface.prepare",
      "preview.surface.adopt",
      "preview.surface.release",
      "preview.surface.hidden",
      "preview.surface.navigate",
      "preview:design.set-inspect",
      "preview:design.set-annotation-guard",
      "preview:design.reveal-note",
      "preview:automation.execute",
      "preview:automation.begin-renderer-operation",
      "preview:automation.finish-renderer-operation",
      "preview:automation.cancel",
      "preview:automation.interrupt",
      "preview:automation.hand-back",
      "preview:automation.release-agent-control",
      "preview:automation.describe-target",
      "preview:automation.media-source",
      "preview:automation.recording-cursor",
      "preview:open-guest-devtools",
      "preview:get-perf-counters",
    ];
    const registeredChannels = [...previewTest.handlers.keys()];

    expect(registeredChannels).toEqual(expect.arrayContaining(expectedChannels));
    expect(new Set(registeredChannels).size).toBe(expectedChannels.length);
    expect(previewTest.ipcMain.on).toHaveBeenCalledWith(
      "mcode:browser-clipboard-trust",
      expect.any(Function),
    );
    expect(previewTest.ipcMain.on).toHaveBeenCalledWith(
      "preview:automation.subscribe",
      expect.any(Function),
    );
    expect(previewTest.ipcMain.on).toHaveBeenCalledWith(
      "preview:automation.heartbeat.subscribe",
      expect.any(Function),
    );
    expect(previewTest.previewSession.webRequest.onCompleted).toHaveBeenCalledWith(
      { urls: ["http://*/*", "https://*/*"] },
      expect.any(Function),
    );
    expect(previewTest.session.fromPartition).toHaveBeenCalledWith("persist:mcode-browser-11111111-1111-4111-8111-111111111111");
  });

  it("rejects malformed bounds and validates invalid URLs before requiring an active guest", async () => {
    const sender = { id: 301, isDestroyed: vi.fn(() => false), send: vi.fn() };
    const win = {
      id: 31,
      webContents: sender,
      isDestroyed: vi.fn(() => false),
      isFocused: vi.fn(() => true),
    };
    previewTest.browserWindowFromWebContents.mockReturnValue(win);
    sessions.delete(win.id);
    const session = getSession(win as never);
    const sync = previewTest.handlers.get("preview:sync")!;

    for (const bounds of [
      { x: 0, y: 0, width: Number.NaN, height: 100 },
      { x: 0, y: 0, width: 100, height: Number.POSITIVE_INFINITY },
      { x: 0, y: 0, width: "100", height: 100 },
    ]) {
      await sync({ sender }, { visible: false, bounds, workspaceId: "11111111-1111-4111-8111-111111111111" });
      expect(session.lastBounds).toBeNull();
    }

    const navigate = previewTest.handlers.get("preview:navigate")!;
    await expect(navigate({ sender }, "")).resolves.toEqual({ ok: false, error: "empty-url" });
    await expect(navigate({ sender }, "file://attacker/share/page.html")).resolves.toEqual({
      ok: false,
      error: "sensitive-file",
    });

    if (session.discardHiddenTimer) clearTimeout(session.discardHiddenTimer);
    sessions.delete(win.id);
  });

  it("disposes the real window session and adopted Preview surfaces", async () => {
    const sender = {
      id: 101,
      isDestroyed: vi.fn(() => false),
      send: vi.fn(),
    };
    const win = {
      id: 7,
      webContents: sender,
      isDestroyed: vi.fn(() => false),
      isFocused: vi.fn(() => true),
    };
    previewTest.browserWindowFromWebContents.mockReturnValue(win);

    const openTab = previewTest.handlers.get("preview:tabs.open")!;
    const opened = (await openTab(
      { sender },
      { threadId: "thread-1", workspaceId: "11111111-1111-4111-8111-111111111111" },
    )) as { ok: true; data: { tabId: string } };
    const surface = {
      identity: {
        workspaceId: "11111111-1111-4111-8111-111111111111",
        scope: { kind: "thread" as const, id: "thread-1" },
        tabId: opened.data.tabId,
      },
      generation: 1,
    };
    const adoptionToken = "adoption-token-1";
    const prepare = previewTest.handlers.get("preview.surface.prepare")!;
    expect(await prepare({ sender }, { surface, adoptionToken })).toEqual({ ok: true });

    const guest = {
      id: 202,
      hostWebContents: sender,
      session: previewTest.previewSession,
      getType: vi.fn(() => "webview"),
      getURL: vi.fn(() => `about:blank#${adoptionToken}`),
      isDestroyed: vi.fn(() => false),
      setWindowOpenHandler: vi.fn(),
      once: vi.fn(),
      on: vi.fn(),
      removeListener: vi.fn(),
    };
    previewTest.electronWebContents.getAllWebContents.mockReturnValue([guest]);
    const adopt = previewTest.handlers.get("preview.surface.adopt")!;
    expect(await adopt({ sender }, { surface, adoptionToken })).toEqual({ ok: true });

    await previewTest.handlers.get("preview:sync")!({ sender }, {
      visible: true, bounds: { x: 0, y: 0, width: 800, height: 600 },
      workspaceId: "11111111-1111-4111-8111-111111111111", threadId: "thread-1",
    });
    const clearCookies = previewTest.handlers.get("preview:clear-cookies")!;
    const clearCache = previewTest.handlers.get("preview:clear-cache")!;
    await clearCookies({ sender });
    await clearCache({ sender });
    expect(previewTest.previewSession.clearStorageData.mock.calls).toEqual([[{ storages: ["cookies"] }]]);
    expect(previewTest.previewSession.clearCache).toHaveBeenCalledTimes(1);
    guest.session = { ...previewTest.previewSession };
    await clearCookies({ sender });
    await clearCache({ sender });
    expect(previewTest.previewSession.clearStorageData).toHaveBeenCalledTimes(1);
    expect(previewTest.previewSession.clearCache).toHaveBeenCalledTimes(1);

    guest.session = previewTest.previewSession;
    const clearFailure = new Error("cache unavailable");
    previewTest.previewSession.clearCache.mockRejectedValueOnce(clearFailure);
    await expect(clearCache({ sender })).rejects.toBe(clearFailure);
    let finishClear = () => {};
    previewTest.previewSession.clearCache.mockImplementationOnce(() => new Promise<void>((resolve) => {
      finishClear = resolve;
    }));
    const pendingClear = clearCache({ sender });
    const oldTabId = opened.data.tabId;
    disposePreviewForWindow(win as never);
    try {
      await expect(pendingClear).resolves.toBeUndefined();
    } finally {
      finishClear();
    }

    expect(guest.removeListener).toHaveBeenCalled();
    expect(guest.setWindowOpenHandler).toHaveBeenCalledTimes(2);

    const reopened = (await openTab(
      { sender },
      { threadId: "thread-1", workspaceId: "11111111-1111-4111-8111-111111111111" },
    )) as { ok: true; data: { tabId: string } };
    expect(reopened.data.tabId).not.toBe(oldTabId);
  });

  it("does not restart discard work when a visible sync finishes after window disposal", async () => {
    const sender = { id: 401, isDestroyed: vi.fn(() => false), send: vi.fn() };
    const win = { id: 41, webContents: sender, isDestroyed: vi.fn(() => false), isFocused: vi.fn(() => true) };
    previewTest.browserWindowFromWebContents.mockReturnValue(win);
    const session = getSession(win as never);
    const pending = previewTest.handlers.get("preview:sync")!({ sender }, {
      visible: true,
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      workspaceId: "11111111-1111-4111-8111-111111111111",
      threadId: "closing-thread",
      resumeUrlHint: "https://example.test/late",
    });

    disposePreviewForWindow(win as never);
    await pending;

    expect(sessions.has(win.id)).toBe(false);
    expect(session.resumePreviewUrl).toBeNull();
    expect(session.discardSweepTimer).toBeNull();
    expect(session.discardHiddenTimer).toBeNull();
  });

  it("settles resolve-only navigation when its window closes before resolution completes", async () => {
    const sender = { id: 501, isDestroyed: vi.fn(() => false), send: vi.fn() };
    const win = { id: 51, webContents: sender, isDestroyed: vi.fn(() => false), isFocused: vi.fn(() => true) };
    previewTest.browserWindowFromWebContents.mockReturnValue(win);
    const resolve = previewTest.handlers.get("preview:resolve-navigation")!;
    await expect(resolve({ sender }, "localhost:3000")).resolves.toEqual({ ok: true, url: "http://localhost:3000" });
    const pending = resolve({ sender }, "https://example.test/late");

    disposePreviewForWindow(win as never);

    await expect(pending).resolves.toEqual({ ok: false, error: "no-window" });
    previewTest.browserWindowFromWebContents.mockReturnValue(null);
    await expect(resolve({ sender }, "https://example.test")).resolves.toEqual({ ok: false, error: "no-window" });
  });

  it("refuses an attachment without a prepared token through the public interface", () => {
    const params = { partition: "persist:attacker" };
    expect(hardenPreviewWebviewAttachment({}, params, resolvePreviewGuestPreloadPath("C:/mcode/dist/main"), 7)).toBe(false);
    expect(params.partition).toBe("persist:attacker");
  });

  it("validates profile IPC senders, UUIDs and bounded complete lists", async () => {
    const remove = previewTest.handlers.get("preview:profiles.remove")!;
    const reconcile = previewTest.handlers.get("preview:profiles.reconcile")!;
    const sender = { send: vi.fn() };
    previewTest.browserWindowFromWebContents.mockReturnValue({ webContents: sender, isDestroyed: () => false });
    for (const invalid of ["../escape", "", 42, null]) {
      expect(() => remove({ sender }, invalid)).toThrow();
    }
    for (const invalid of [null, ["../escape"], Array(10_001).fill("11111111-1111-4111-8111-111111111111")]) {
      expect(() => reconcile({ sender }, invalid)).toThrow();
    }
    await expect(reconcile({ sender }, ["11111111-1111-4111-8111-111111111111"])).resolves.toBeUndefined();
    await expect(remove({ sender }, "22222222-2222-4222-8222-222222222222")).resolves.toBeUndefined();
    expect(() => remove({ sender: {} }, "11111111-1111-4111-8111-111111111111")).toThrow();
  });

  it("resolves a workspace Preview URL and rejects traversal", async () => {
    const workspacePath = await NodeFSPromises.mkdtemp(NodePath.join(NodeOS.tmpdir(), "mcode-preview-feature-"));
    try {
      await NodeFSPromises.mkdir(NodePath.join(workspacePath, "sub"));
      await NodeFSPromises.writeFile(NodePath.join(workspacePath, "sub", "page.html"), "<h1>Page</h1>");

      await expect(
        resolveMcodeWorkspacePreviewUrl("mcode-workspace:///sub/page.html", workspacePath),
      ).resolves.toEqual({
        ok: true,
        url: NodeURL.pathToFileURL(NodePath.join(workspacePath, "sub", "page.html")).href,
      });
      await expect(
        resolveMcodeWorkspacePreviewUrl("mcode-workspace:///%2e%2e%2Fescape.html", workspacePath),
      ).resolves.toEqual({ ok: false, error: "invalid-url" });
    } finally {
      await NodeFSPromises.rm(workspacePath, { recursive: true, force: true });
    }
  });
});
