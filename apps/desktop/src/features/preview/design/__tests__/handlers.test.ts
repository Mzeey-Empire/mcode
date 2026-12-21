import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { JSDOM } from "jsdom";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getSession,
  previewTabScopeKey,
  sessions,
  type PreviewSession,
} from "../../state/window-session.js";
import {
  _resetAdoptionRegistryForTests,
  registerPreviewSurfaceHandlers,
} from "../../surfaces/registry.js";
import { registerDesignModeHandlers } from "../handlers.js";

const ipcHandlers: Record<string, (...args: unknown[]) => unknown> = {};
const fakeGuests: FakeGuest[] = [];
const allWindows: FakeWindow[] = [];
const profileRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-design-profiles-"));
afterAll(() => NodeFS.rmSync(profileRoot, { recursive: true, force: true }));
const previewPartition = {
  setPermissionCheckHandler: vi.fn(),
  setPermissionRequestHandler: vi.fn(),
  on: vi.fn(),
  webRequest: { onCompleted: vi.fn() },
};

interface FakeWindow extends NodeEvents.EventEmitter {
  id: number;
  destroyed: boolean;
  isDestroyed: () => boolean;
  webContents: FakeHostWebContents;
}

interface FakeHostWebContents {
  isDestroyed: () => boolean;
  send: ReturnType<typeof vi.fn>;
}

class FakeGuest extends NodeEvents.EventEmitter {
  public destroyed = false;
  public loading = false;
  public url: string;
  public readonly hostWebContents: FakeHostWebContents;
  public readonly session = previewPartition;
  public readonly dom: JSDOM;
  public readonly executeJavaScript: ReturnType<typeof vi.fn>;
  public readonly setWindowOpenHandler = vi.fn();

  public constructor(host: FakeWindow, adoptionToken: string) {
    super();
    this.hostWebContents = host.webContents;
    this.url = `about:blank#${adoptionToken}`;
    this.dom = new JSDOM("<!doctype html><html><body><button id='target'>Target</button></body></html>", {
      runScripts: "outside-only",
    });
    this.executeJavaScript = vi.fn(async (script: string, _userGesture: boolean) => this.dom.window.eval(script));
    fakeGuests.push(this);
  }

  public getType(): string {
    return "webview";
  }

  public getURL(): string {
    return this.url;
  }

  public isDestroyed(): boolean {
    return this.destroyed;
  }

  public isLoading(): boolean {
    return this.loading;
  }
}

function makeWindow(id: number): FakeWindow {
  const window: FakeWindow = Object.assign(new NodeEvents.EventEmitter(), {
    id,
    destroyed: false,
    isDestroyed: () => window.destroyed,
    webContents: { isDestroyed: () => false, send: vi.fn() },
  });
  return window;
}

function makeSession(window: FakeWindow, activeTabId: string, tabIds: string[]): PreviewSession {
  const session = getSession(window as never);
  session.workspaceId = "11111111-1111-4111-8111-111111111111";
  session.lastPreviewThreadId = "thread-A";
  session.tabsByThread.set(previewTabScopeKey("11111111-1111-4111-8111-111111111111", "thread-A"), {
    threadId: "thread-A",
    activeTabId,
    tabs: tabIds.map((id, index) => ({
      id,
      threadId: "thread-A",
      resumeUrl: null,
      title: null,
      faviconUrl: null,
      lastActiveAt: tabIds.length - index,
    })),
  });
  return session;
}

function surface(tabId: string, generation = 1) {
  return {
    identity: {
      workspaceId: "11111111-1111-4111-8111-111111111111",
      scope: { kind: "thread" as const, id: "thread-A" },
      tabId,
    },
    generation,
  };
}

function invoke(channel: string, payload: unknown, sender: FakeHostWebContents): unknown {
  return ipcHandlers[channel]!({ sender } as unknown, payload);
}

function prepareAndAdopt(window: FakeWindow, tabId: string, adoptionToken: string, generation = 1): void {
  const payload = { surface: surface(tabId, generation), adoptionToken };
  expect(invoke("preview.surface.prepare", payload, window.webContents)).toEqual({ ok: true });
  expect(invoke("preview.surface.adopt", payload, window.webContents)).toEqual({ ok: true });
}

function pageValue(guest: FakeGuest, name: string): unknown {
  return (guest.dom.window as unknown as Record<string, unknown>)[name];
}

function inspectOverlay(guest: FakeGuest): HTMLElement | null {
  return guest.dom.window.document.querySelector("html > div");
}

function dispatchClick(guest: FakeGuest): { event: MouseEvent; listener: ReturnType<typeof vi.fn> } {
  const target = guest.dom.window.document.getElementById("target")!;
  const listener = vi.fn();
  target.addEventListener("click", listener);
  const event = new guest.dom.window.MouseEvent("click", { bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  target.removeEventListener("click", listener);
  return { event, listener };
}

vi.mock("electron", () => ({
  app: { getPath: () => profileRoot },
  BrowserWindow: {
    fromWebContents: vi.fn((sender: unknown) =>
      allWindows.find((window) => window.webContents === sender) ?? null,
    ),
  },
  ipcMain: {
    on: vi.fn(),
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      ipcHandlers[channel] = handler;
    }),
  },
  session: {
    fromPartition: vi.fn(() => previewPartition),
  },
  webContents: {
    getAllWebContents: vi.fn(() => fakeGuests),
  },
}));

describe("Preview design mode handlers", () => {
  beforeEach(() => {
    fakeGuests.length = 0;
    allWindows.length = 0;
    sessions.clear();
    _resetAdoptionRegistryForTests();
    registerPreviewSurfaceHandlers();
    registerDesignModeHandlers();
  });

  it("enables and disables inspect only on the active adopted guest", async () => {
    const window = makeWindow(11);
    allWindows.push(window);
    makeSession(window, "tab-active", ["tab-active", "tab-inactive"]);
    const activeGuest = new FakeGuest(window, "active-token");
    const inactiveGuest = new FakeGuest(window, "inactive-token");
    prepareAndAdopt(window, "tab-active", "active-token");
    prepareAndAdopt(window, "tab-inactive", "inactive-token");

    expect(await invoke("preview:design.set-inspect", { enabled: true }, window.webContents)).toEqual({ ok: true });
    expect(activeGuest.executeJavaScript).toHaveBeenCalledTimes(1);
    expect(pageValue(activeGuest, "__mcodeInspectActive")).toBe(true);
    const overlay = inspectOverlay(activeGuest);
    expect(overlay).not.toBeNull();
    activeGuest.dom.window.document.getElementById("target")!.dispatchEvent(
      new activeGuest.dom.window.MouseEvent("mousemove", { bubbles: true }),
    );
    expect((overlay as HTMLElement).style.display).toBe("block");
    expect(inactiveGuest.executeJavaScript).not.toHaveBeenCalled();
    expect(pageValue(inactiveGuest, "__mcodeInspectActive")).toBeUndefined();
    expect(inspectOverlay(inactiveGuest)).toBeNull();

    expect(await invoke("preview:design.set-inspect", { enabled: false }, window.webContents)).toEqual({ ok: true });
    expect(activeGuest.executeJavaScript).toHaveBeenCalledTimes(2);
    expect(pageValue(activeGuest, "__mcodeInspectActive")).toBeUndefined();
    expect(pageValue(activeGuest, "__mcodeInspectTeardown")).toBeUndefined();
    expect(inspectOverlay(activeGuest)).toBeNull();
    overlay!.style.display = "none";
    activeGuest.dom.window.document.getElementById("target")!.dispatchEvent(
      new activeGuest.dom.window.MouseEvent("mousemove", { bubbles: true }),
    );
    expect(overlay!.style.display).toBe("none");
  }, 15_000);

  it("enables and disables the annotation guard on the active adopted guest", async () => {
    const window = makeWindow(13);
    allWindows.push(window);
    makeSession(window, "tab-active", ["tab-active", "tab-inactive"]);
    const activeGuest = new FakeGuest(window, "active-token");
    const inactiveGuest = new FakeGuest(window, "inactive-token");
    prepareAndAdopt(window, "tab-active", "active-token");
    prepareAndAdopt(window, "tab-inactive", "inactive-token");

    expect(await invoke("preview:design.set-annotation-guard", { enabled: true }, window.webContents)).toEqual({ ok: true });
    expect(pageValue(activeGuest, "__mcodeAnnotationGuardActive")).toBe(true);
    const blocked = dispatchClick(activeGuest);
    expect(blocked.event.defaultPrevented).toBe(true);
    expect(blocked.listener).not.toHaveBeenCalled();
    const inactive = dispatchClick(inactiveGuest);
    expect(inactive.event.defaultPrevented).toBe(false);
    expect(inactive.listener).toHaveBeenCalledTimes(1);
    expect(pageValue(inactiveGuest, "__mcodeAnnotationGuardActive")).toBeUndefined();

    expect(await invoke("preview:design.set-annotation-guard", { enabled: false }, window.webContents)).toEqual({ ok: true });
    expect(pageValue(activeGuest, "__mcodeAnnotationGuardActive")).toBeUndefined();
    expect(pageValue(activeGuest, "__mcodeAnnotationGuardTeardown")).toBeUndefined();
    const restored = dispatchClick(activeGuest);
    expect(restored.event.defaultPrevented).toBe(false);
    expect(restored.listener).toHaveBeenCalledTimes(1);
    expect(activeGuest.executeJavaScript).toHaveBeenCalledTimes(2);
    expect(inactiveGuest.executeJavaScript).not.toHaveBeenCalled();
  }, 15_000);

  it("returns explicit failures for unavailable windows, guests, and scripts", async () => {
    const missingWindowSender = { isDestroyed: () => false, send: vi.fn() };
    expect(await invoke("preview:design.set-inspect", { enabled: true }, missingWindowSender)).toEqual({
      ok: false,
      error: "no-window",
    });

    const window = makeWindow(14);
    allWindows.push(window);
    makeSession(window, "tab-active", ["tab-active"]);
    expect(await invoke("preview:design.set-inspect", { enabled: true }, window.webContents)).toEqual({
      ok: false,
      error: "no-view",
    });

    const guest = new FakeGuest(window, "active-token");
    prepareAndAdopt(window, "tab-active", "active-token");
    guest.destroyed = true;
    guest.emit("destroyed");
    expect(await invoke("preview:design.set-annotation-guard", { enabled: true }, window.webContents)).toEqual({
      ok: false,
      error: "no-view",
    });

    const liveGuest = new FakeGuest(window, "replacement-token");
    prepareAndAdopt(window, "tab-active", "replacement-token", 2);
    liveGuest.executeJavaScript.mockRejectedValueOnce(new Error("guest rejected"));
    expect(await invoke("preview:design.set-inspect", { enabled: true }, window.webContents)).toEqual({
      ok: false,
      error: "script-failed",
    });
    liveGuest.executeJavaScript.mockRejectedValueOnce(new Error("guest rejected annotation guard"));
    expect(await invoke("preview:design.set-annotation-guard", { enabled: true }, window.webContents)).toEqual({
      ok: false,
      error: "script-failed",
    });

    window.destroyed = true;
    expect(await invoke("preview:design.set-annotation-guard", { enabled: true }, window.webContents)).toEqual({
      ok: false,
      error: "no-window",
    });
  });

  describe("reveal-note", () => {
    function adoptLoadedGuest(windowId: number) {
      const window = makeWindow(windowId);
      allWindows.push(window);
      makeSession(window, "tab-active", ["tab-active"]);
      const guest = new FakeGuest(window, "active-token");
      prepareAndAdopt(window, "tab-active", "active-token");
      guest.url = "https://shop.example/products";
      const scrollIntoView = vi.fn();
      const scrollTo = vi.fn();
      Object.assign(guest.dom.window.Element.prototype, { scrollIntoView });
      Object.assign(guest.dom.window, { scrollTo });
      return { window, guest, scrollIntoView, scrollTo };
    }
    const bounds = { x: 400, y: 2000, width: 100, height: 40 };

    it("scrolls to the element when the selector names exactly one", async () => {
      const { window, scrollIntoView, scrollTo } = adoptLoadedGuest(21);

      const result = await invoke("preview:design.reveal-note", { selector: "#target", bounds }, window.webContents);

      expect(result).toEqual({ ok: true });
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
      expect(scrollTo).not.toHaveBeenCalled();
    });

    it.each([
      ["matches nothing", "#missing"],
      ["is not a valid selector", "Buy now (button)"],
    ])("centres the document bounds when the selector %s", async (_label, selector) => {
      const { window, guest, scrollIntoView, scrollTo } = adoptLoadedGuest(22);

      const result = await invoke("preview:design.reveal-note", { selector, bounds }, window.webContents);

      expect(result).toEqual({ ok: true });
      expect(scrollIntoView).not.toHaveBeenCalled();
      expect(scrollTo).toHaveBeenCalledWith({
        left: bounds.x + bounds.width / 2 - guest.dom.window.innerWidth / 2,
        top: bounds.y + bounds.height / 2 - guest.dom.window.innerHeight / 2,
        behavior: "instant",
      });
    });

    it("rejects a target whose bounds are not finite numbers", async () => {
      const { window, guest } = adoptLoadedGuest(23);

      const result = await invoke(
        "preview:design.reveal-note",
        { selector: null, bounds: { ...bounds, y: Number.NaN } },
        window.webContents,
      );

      expect(result).toEqual({ ok: false, error: "invalid-target" });
      expect(guest.executeJavaScript).not.toHaveBeenCalled();
    });

    it("waits for a page that is still loading before it scrolls", async () => {
      const { window, guest, scrollTo } = adoptLoadedGuest(24);
      guest.loading = true;

      const pending = invoke("preview:design.reveal-note", { selector: null, bounds }, window.webContents);
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(guest.executeJavaScript).not.toHaveBeenCalled();
      guest.loading = false;

      expect(await pending).toEqual({ ok: true });
      expect(scrollTo).toHaveBeenCalledTimes(1);
    });

    it("cancels polling and removes the close listener when the window closes", async () => {
      const { window, guest } = adoptLoadedGuest(25);
      guest.loading = true;
      vi.useFakeTimers();
      try {
        const pending = invoke("preview:design.reveal-note", { selector: null, bounds }, window.webContents);
        await vi.advanceTimersByTimeAsync(100);
        expect(window.listenerCount("closed")).toBe(1);
        window.destroyed = true;
        window.emit("closed");

        expect(await pending).toEqual({ ok: false, error: "no-view" });
        expect(window.listenerCount("closed")).toBe(0);
        expect(vi.getTimerCount()).toBe(0);
        expect(guest.executeJavaScript).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it("uses the guest at the deadline and releases polling and the close listener", async () => {
      const { window, guest, scrollTo } = adoptLoadedGuest(26);
      guest.loading = true;
      vi.useFakeTimers();
      try {
        const pending = invoke("preview:design.reveal-note", { selector: null, bounds }, window.webContents);
        await vi.advanceTimersByTimeAsync(4_999);
        expect(guest.executeJavaScript).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);

        expect(await pending).toEqual({ ok: true });
        expect(scrollTo).toHaveBeenCalledTimes(1);
        expect(window.listenerCount("closed")).toBe(0);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
