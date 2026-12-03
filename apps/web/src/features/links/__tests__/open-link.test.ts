// @vitest-environment jsdom
import { createMockThread, createMockWorkspace } from "@mcode/contracts/testing";
import { getDefaultSettings, type Settings } from "@mcode/contracts/models/settings";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { useDiffStore } from "@/stores/diffStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { useUiStore } from "@/stores/uiStore";
import { openLink, openLinkAt } from "../open-link";
import type { LinkDestination } from "../link-destinations";

const openUrlInPreview = vi.hoisted(() => vi.fn());
vi.mock("@/features/preview/navigation/open-url-in-preview", () => ({ openUrlInPreview }));

const PR_URL = "https://github.com/Acme/App/pull/12";
const WEB_URL = "https://example.com/docs";
const PLAIN = { ctrlKey: false, metaKey: false };
const CTRL = { ctrlKey: true, metaKey: false };
const CMD = { ctrlKey: false, metaKey: true };

const workspace = createMockWorkspace({ id: "ws-1" });
const thread = createMockThread({ id: "t1", workspace_id: "ws-1" });
const otherThread = createMockThread({ id: "t2", workspace_id: "ws-1" });

let openExternalUrl: ReturnType<typeof vi.fn>;

function chooseLinks(links: Partial<{ [K in keyof Settings["links"]]: Partial<Settings["links"][K]> }>): void {
  const defaults = getDefaultSettings();
  useSettingsStore.setState({
    settings: {
      ...defaults,
      links: {
        pullRequest: { ...defaults.links.pullRequest, ...links.pullRequest },
        web: { ...defaults.links.web, ...links.web },
      },
    },
  });
}

function panelOf(threadId: string) {
  return useDiffStore.getState().getRightPanel("ws-1", threadId);
}

beforeEach(() => {
  openUrlInPreview.mockClear();
  openExternalUrl = vi.fn();
  window.desktopBridge = { openExternalUrl, preview: {} } as unknown as typeof window.desktopBridge;
  useDiffStore.setState({ rightPanelByThread: {}, rightPanelFallbackByWorkspace: {} });
  useUiStore.setState({ primarySurface: "chat" });
  useWorkspaceStore.setState({
    workspaces: [workspace],
    threads: [thread, otherThread],
    activeWorkspaceId: "ws-1",
    activeThreadId: "t1",
    setActiveThread: (id: string | null) => useWorkspaceStore.setState({ activeThreadId: id }),
    setActiveWorkspace: (id: string | null) => useWorkspaceStore.setState({ activeWorkspaceId: id }),
  });
  chooseLinks({});
});

afterEach(() => {
  delete (window as unknown as Record<string, unknown>).desktopBridge;
  vi.unstubAllGlobals();
});

describe("a pull request link", () => {
  it("opens its tab in the right panel on a plain click, by default", () => {
    openLink({ url: PR_URL, threadId: "t1", event: PLAIN });

    expect(useDiffStore.getState().getRightPanelVisible("ws-1", "t1")).toBe(true);
    expect(panelOf("t1").activeTabId).toBe("pull-request:acme/app#12");
    expect(openExternalUrl).not.toHaveBeenCalled();
    expect(openUrlInPreview).not.toHaveBeenCalled();
  });

  it.each([["Ctrl", CTRL], ["Cmd", CMD]])("opens it on GitHub in the in-app Browser on %s+click, by default", (_name, event) => {
    openLink({ url: PR_URL, threadId: "t1", event });

    expect(openUrlInPreview).toHaveBeenCalledWith({ url: PR_URL, threadId: "t1" });
    expect(panelOf("t1").activeTabId).not.toBe("pull-request:acme/app#12");
    expect(openExternalUrl).not.toHaveBeenCalled();
  });

  it.each<[LinkDestination, "panel" | "browser" | "system"]>([
    ["panel", "panel"],
    ["browser", "browser"],
    ["system", "system"],
  ])("follows the Click choice %s and ignores the modified-click choice", (click, expected) => {
    chooseLinks({ pullRequest: { click, modifiedClick: click === "system" ? "panel" : "system" } });
    openLink({ url: PR_URL, threadId: "t1", event: PLAIN });

    expect(panelOf("t1").activeTabId === "pull-request:acme/app#12").toBe(expected === "panel");
    expect(openUrlInPreview.mock.calls.length).toBe(expected === "browser" ? 1 : 0);
    expect(openExternalUrl.mock.calls.length).toBe(expected === "system" ? 1 : 0);
  });

  it.each<[LinkDestination, "panel" | "browser" | "system"]>([
    ["panel", "panel"],
    ["browser", "browser"],
    ["system", "system"],
  ])("follows the modified-click choice %s on Ctrl+click", (modifiedClick, expected) => {
    chooseLinks({ pullRequest: { click: modifiedClick === "system" ? "panel" : "system", modifiedClick } });
    openLink({ url: PR_URL, threadId: "t1", event: CTRL });

    expect(panelOf("t1").activeTabId === "pull-request:acme/app#12").toBe(expected === "panel");
    expect(openUrlInPreview.mock.calls.length).toBe(expected === "browser" ? 1 : 0);
    expect(openExternalUrl.mock.calls.length).toBe(expected === "system" ? 1 : 0);
  });

  it("opens a pull request that already has a tab by focusing it, not adding another", () => {
    openLink({ url: PR_URL, threadId: "t1", event: PLAIN });
    openLink({ url: "https://github.com/acme/app/pull/12", threadId: "t1", event: PLAIN });

    const prTabs = panelOf("t1").tabInstances.filter((tab) => tab.type === "pull-request");
    expect(prTabs).toHaveLength(1);
  });

  it("opens the system browser when the right panel has no thread to belong to", () => {
    openLink({ url: PR_URL, threadId: null, event: PLAIN });

    expect(openExternalUrl).toHaveBeenCalledWith(PR_URL);
  });

  it("opens the system browser when the in-app Browser has no thread to own the tab", () => {
    openLink({ url: PR_URL, threadId: null, event: CTRL });

    expect(openUrlInPreview).not.toHaveBeenCalled();
    expect(openExternalUrl).toHaveBeenCalledWith(PR_URL);
  });

  it("opens a new browser tab in the web app, which has no desktop bridge", () => {
    delete (window as unknown as Record<string, unknown>).desktopBridge;
    const open = vi.fn();
    vi.stubGlobal("open", open);
    chooseLinks({ pullRequest: { click: "system" } });

    openLink({ url: PR_URL, threadId: "t1", event: PLAIN });

    expect(open).toHaveBeenCalledWith(PR_URL, "_blank", "noopener,noreferrer");
  });
});

describe("any other web link", () => {
  it("opens in the system browser on a plain click and in the in-app Browser on Ctrl+click, by default", () => {
    openLink({ url: WEB_URL, threadId: "t1", event: PLAIN });
    expect(openExternalUrl).toHaveBeenCalledWith(WEB_URL);
    expect(openUrlInPreview).not.toHaveBeenCalled();

    openLink({ url: WEB_URL, threadId: "t1", event: CTRL });
    expect(openUrlInPreview).toHaveBeenCalledWith({ url: WEB_URL, threadId: "t1" });
  });

  it("follows the web choices and not the pull request ones", () => {
    chooseLinks({ pullRequest: { click: "panel" }, web: { click: "browser", modifiedClick: "system" } });

    openLink({ url: WEB_URL, threadId: "t1", event: PLAIN });
    expect(openUrlInPreview).toHaveBeenCalledWith({ url: WEB_URL, threadId: "t1" });

    openLink({ url: WEB_URL, threadId: "t1", event: CMD });
    expect(openExternalUrl).toHaveBeenCalledWith(WEB_URL);
    expect(panelOf("t1").tabInstances.some((tab) => tab.type === "pull-request")).toBe(false);
  });

  it("treats a lookalike host as an ordinary web link, never a pull request tab", () => {
    openLink({ url: "https://github.com.evil.example/Acme/App/pull/12", threadId: "t1", event: PLAIN });

    expect(openExternalUrl).toHaveBeenCalledWith("https://github.com.evil.example/Acme/App/pull/12");
    expect(panelOf("t1").tabInstances.some((tab) => tab.type === "pull-request")).toBe(false);
  });

  it("never opens an address that is not http or https", () => {
    for (const url of ["javascript:alert(1)", "file:///etc/passwd", "mailto:a@b.c"]) openLink({ url, threadId: "t1", event: PLAIN });

    expect(openExternalUrl).not.toHaveBeenCalled();
    expect(openUrlInPreview).not.toHaveBeenCalled();
  });
});

describe("openLinkAt", () => {
  it("opens a web link in the right panel's place by falling back to the system browser", () => {
    openLinkAt(WEB_URL, "panel", "t1");

    expect(openExternalUrl).toHaveBeenCalledWith(WEB_URL);
    expect(useDiffStore.getState().getRightPanelVisible("ws-1", "t1")).toBe(false);
  });

  it("opens a pull request in another thread's panel after selecting that thread", () => {
    openLinkAt(PR_URL, "panel", "t2");

    expect(useWorkspaceStore.getState().activeThreadId).toBe("t2");
    expect(panelOf("t2").activeTabId).toBe("pull-request:acme/app#12");
  });

  it.each([["the open thread", "t1"], ["another thread", "t2"]])(
    "leaves the Pull requests page to show %s's panel",
    (_label, threadId) => {
      useUiStore.getState().setPrimarySurface("pullRequests");

      openLinkAt(PR_URL, "panel", threadId);

      expect(useUiStore.getState().primarySurface).toBe("chat");
      expect(useWorkspaceStore.getState().activeThreadId).toBe(threadId);
      expect(panelOf(threadId).activeTabId).toBe("pull-request:acme/app#12");
    },
  );

  it("falls back to the system browser when the thread is unknown", () => {
    openLinkAt(PR_URL, "panel", "missing-thread");

    expect(openExternalUrl).toHaveBeenCalledWith(PR_URL);
  });
});
