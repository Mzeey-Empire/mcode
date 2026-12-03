import {
  createMockChecksStatus,
  createMockLinkChecks,
  createMockPullRequestStackMembership,
  createMockThread,
  createMockThreadPullRequest,
  createMockWorkspace,
} from "@mcode/contracts/testing";
import type { ThreadPullRequest } from "@mcode/contracts/models/thread-pull-request";
import { mockTransport } from "@/__tests__/mocks/transport";
import { ThreadOverview } from "@/components/chat/ThreadOverview";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { usePullRequestStackStore } from "@/features/pull-requests/stacks/pullRequestStackStore";
import { useOverviewStore } from "@/stores/overviewStore";
import { createEmptyThreadRecord } from "@/stores/thread-record";
import { useThreadStore } from "@/stores/threadStore";
import { pushEmitter } from "@/transport/ws-transport";
import { startPushListeners, stopPushListeners } from "@/transport/ws-events";
import { getDefaultSettings, type Settings } from "@mcode/contracts/models/settings";
import { useDiffStore } from "@/stores/diffStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/transport", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/transport")>(),
  getTransport: () => mockTransport,
}));

const thread = createMockThread({
  id: "lines-thread", workspace_id: "lines-workspace", provider: "claude", mode: "worktree", checkout_state: "named", branch: "feat/lines",
  pull_requests: [
    createMockThreadPullRequest({ number: 124, state: "open", title: "Add per-link checks", url: "https://github.com/o/r/pull/124", linkVersion: "g124" }),
    createMockThreadPullRequest({ number: 130, state: "draft", title: "Follow-up", url: "https://github.com/o/r/pull/130", linkVersion: "g130" }),
    createMockThreadPullRequest({ number: 99, state: "merged", title: "Shipped", url: "https://github.com/o/r/pull/99", linkVersion: "g99" }),
  ],
});

function line(number: number): HTMLElement {
  const found = document.querySelector<HTMLElement>(`[data-testid='thread-overview-pr'][data-pr-number='${number}']`);
  if (!found) throw new Error(`No overview line for PR ${number}`);
  return found;
}

it("shows a number-only link with its unknown repository label", async () => {
  const unknown = createMockThreadPullRequest({ number: 57, repository: null, title: null, state: "unresolved", url: null });
  useWorkspaceStore.setState({ threads: [{ ...thread, pull_requests: [unknown] }] });
  render(<ThreadOverview thread={{ ...thread, pull_requests: [unknown] }} threadPaneWidth={1400} />);
  expect(await within(line(57)).findByText("Unknown repository")).toBeVisible();
});

function summaryOf(number: number): HTMLElement | null {
  return within(line(number)).queryByTestId("pull-request-check-summary");
}

async function renderOverview() {
  render(<ThreadOverview thread={thread} threadPaneWidth={1400} />);
  await act(async () => {});
}

describe("thread overview pull request lines", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(mockTransport.getRemoteUrl).mockResolvedValue({ label: "o/r", webUrl: null });
    useWorkspaceStore.setState({
      workspaces: [createMockWorkspace({ id: thread.workspace_id })],
      threads: [thread],
      prUrlsByThreadId: {},
      linkChecks: {},
    });
    usePullRequestStackStore.setState({ byThread: {}, asked: {} });
    vi.mocked(mockTransport.readPullRequestStacks).mockResolvedValue({ ok: true, stacks: [] });
    useOverviewStore.setState({ closedSubjects: new Set(), overlaySubject: null, requestedSubject: null });
    useThreadStore.setState({ records: new Map([[thread.id, createEmptyThreadRecord()]]), recapByThread: {}, runningThreadIds: new Set() });
  });

  afterEach(() => {
    stopPushListeners();
    cleanup();
  });

  it("shows one line per linked PR, each with its own checks, after a reload", async () => {
    useWorkspaceStore.getState().applyThreadChecks({ threadId: thread.id, links: [
      createMockLinkChecks({ prNumber: 124, linkVersion: "g124", checks: createMockChecksStatus({ failing: 1, running: 3, passing: 9 }) }),
      createMockLinkChecks({ prNumber: 130, linkVersion: "g130", checks: createMockChecksStatus({ passing: 2 }) }),
    ] });
    await renderOverview();

    expect(document.querySelectorAll("[data-testid='thread-overview-pr']")).toHaveLength(3);
    expect(summaryOf(124)).toHaveAccessibleName("1 failing · 3 running · 9 passing");
    expect(summaryOf(130)).toHaveAccessibleName("2 passing");
    expect(line(124)).toHaveTextContent("Add per-link checks");
  });

  it("lists a GitHub stack together, bottom first, in the order the panel's list uses", async () => {
    const stacked = {
      ...thread,
      pull_requests: thread.pull_requests.map((pr) => ({ ...pr, repository: "o/r" })),
    };
    useWorkspaceStore.setState({ threads: [stacked] });
    vi.mocked(mockTransport.readPullRequestStacks).mockResolvedValue({
      ok: true,
      stacks: [{ owner: "o", repository: "r", stack: createMockPullRequestStackMembership([130, 124]) }],
    });
    render(<ThreadOverview thread={stacked} threadPaneWidth={1400} />);
    const numbers = () => [...document.querySelectorAll("[data-testid='thread-overview-pr']")].map((row) => row.getAttribute("data-pr-number"));
    // Open ranks ahead of draft, so #124 leads until GitHub says #130 sits below it.
    expect(numbers()).toEqual(["124", "130", "99"]);

    await waitFor(() => expect(numbers()).toEqual(["130", "124", "99"]));
  });

  it("shows no checks on a merged PR even when checks were read before it merged", async () => {
    useWorkspaceStore.setState({ linkChecks: { [thread.id]: {
      99: createMockLinkChecks({ prNumber: 99, linkVersion: "g99", checks: createMockChecksStatus({ failing: 2 }) }),
    } } });
    await renderOverview();

    expect(summaryOf(99)).toBeNull();
  });

  it("updates a PR that is not ranked first when its checks push arrives", async () => {
    startPushListeners();
    await renderOverview();
    expect(summaryOf(130)).toBeNull();

    act(() => pushEmitter.emit("thread.checksUpdated", {
      threadId: thread.id,
      ...createMockLinkChecks({ prNumber: 130, linkVersion: "g130", checks: createMockChecksStatus({ running: 2 }) }),
    }));

    expect(summaryOf(130)).toHaveAccessibleName("2 running");
    expect(summaryOf(124)).toBeNull();
  });

  it("does not paint a push read for a link generation the line no longer has", async () => {
    startPushListeners();
    await renderOverview();

    act(() => pushEmitter.emit("thread.checksUpdated", {
      threadId: thread.id,
      ...createMockLinkChecks({ prNumber: 124, linkVersion: "g-old", checks: createMockChecksStatus({ failing: 5 }) }),
    }));

    expect(summaryOf(124)).toBeNull();
  });

  it("removes a line's checks when its PR is unlinked", async () => {
    startPushListeners();
    useWorkspaceStore.getState().applyLinkChecks(thread.id, createMockLinkChecks({ prNumber: 130, linkVersion: "g130", checks: createMockChecksStatus({ failing: 1 }) }));
    await renderOverview();
    expect(summaryOf(130)).not.toBeNull();

    act(() => pushEmitter.emit("thread.pullRequests", { threadId: thread.id, pullRequests: thread.pull_requests.filter((pr) => pr.number !== 130) }));

    expect(useWorkspaceStore.getState().linkChecks[thread.id]).toBeUndefined();
  });
  describe("watch status", () => {
    type Watch = NonNullable<ThreadPullRequest["watch"]>;
    const active: Watch = { until: "checks", startedAt: "2026-12-01T10:00:00.000Z", endedReason: null, terminalNoticePending: false };
    const publishWatch = (number: number, watch: Watch | null) =>
      act(() => pushEmitter.emit("thread.pullRequests", {
        threadId: thread.id,
        pullRequests: (useWorkspaceStore.getState().threads[0]?.pull_requests ?? []).map((pr) => (pr.number === number ? { ...pr, watch } : pr)),
      }));
    const eyeOn = (number: number) => within(line(number)).queryByRole("img", { name: "Watching" });
    const endedOn = (number: number) => within(line(number)).queryByRole("status");

    /** The app hands the overview the thread from the store, so a push to the store reaches its lines. */
    function LiveOverview() {
      const live = useWorkspaceStore((state) => state.threads.find((candidate) => candidate.id === thread.id)) ?? thread;
      return <ThreadOverview thread={live} threadPaneWidth={1400} />;
    }
    const renderLiveOverview = async () => {
      startPushListeners();
      render(<LiveOverview />);
      await act(async () => {});
    };

    it("shows a neutral eye only while the watch is active, beside the PR's checks", async () => {
      useWorkspaceStore.getState().applyLinkChecks(thread.id, createMockLinkChecks({ prNumber: 124, linkVersion: "g124", checks: createMockChecksStatus({ running: 2 }) }));
      await renderLiveOverview();
      expect(eyeOn(124)).toBeNull();
      expect(endedOn(124)).toBeNull();

      publishWatch(124, active);

      expect(eyeOn(124)).toBeVisible();
      expect(endedOn(124)).toBeNull();
      expect(summaryOf(124)).toHaveAccessibleName("2 running");
      expect(eyeOn(130)).toBeNull();
    });

    it.each(["checks-stalled", "unwatched", "read-failures"] as const)(
      "drops the eye and shows nothing in its place when the watch ends on %s",
      async (endedReason) => {
        await renderLiveOverview();
        publishWatch(124, active);

        publishWatch(124, { ...active, endedReason });

        expect(eyeOn(124)).toBeNull();
        expect(endedOn(124)).toBeNull();
        expect(line(124)).not.toHaveTextContent(/watch/i);
      },
    );

    it("shows nothing for a completed watch whose notice is still pending, or after a merge", async () => {
      await renderLiveOverview();

      publishWatch(130, { ...active, endedReason: "until-reached", terminalNoticePending: true });
      publishWatch(99, { ...active, endedReason: "merged" });

      for (const number of [130, 99]) {
        expect(eyeOn(number)).toBeNull();
        expect(line(number)).not.toHaveTextContent(/watch/i);
      }
    });

    it("offers no watch control on a line", async () => {
      await renderLiveOverview();
      publishWatch(124, active);

      expect(eyeOn(124)).toBeVisible();
      expect(within(line(124)).queryByRole("button", { name: /watch/i })).toBeNull();
    });
  });

  describe("clicking a pull request", () => {
    const openExternalUrl = vi.fn();
    const resolveNavigation = vi.fn(() => new Promise<never>(() => {}));
    const url = (number: number) => `https://github.com/o/r/pull/${number}`;
    const openedTab = () => useDiffStore.getState().getRightPanel(thread.workspace_id, thread.id).activeTabId;
    const useLinks = (pullRequest: Settings["links"]["pullRequest"]) => {
      const defaults = getDefaultSettings();
      useSettingsStore.setState({ settings: { ...defaults, links: { ...defaults.links, pullRequest } } });
    };
    const openLine = (number: number, init: { ctrlKey?: boolean } = {}) => {
      fireEvent.click(within(line(number)).getByTestId("workspace-menu-open-pr"), init);
    };
    const expectOpenedAt = async (destination: "panel" | "browser" | "system", number: number) => {
      if (destination === "browser") await waitFor(() => expect(resolveNavigation).toHaveBeenCalledWith(url(number), expect.anything()));
      else expect(resolveNavigation).not.toHaveBeenCalled();
      expect(openExternalUrl.mock.calls.map(([address]) => address)).toEqual(destination === "system" ? [url(number)] : []);
      expect(openedTab() === `pull-request:o/r#${number}`).toBe(destination === "panel");
    };

    beforeEach(() => {
      Object.assign(window, { desktopBridge: { openExternalUrl, preview: { resolveNavigation } } });
      useDiffStore.setState({ rightPanelByThread: {}, rightPanelFallbackByWorkspace: {} });
      useSettingsStore.setState({ settings: getDefaultSettings() });
    });

    afterEach(() => {
      Reflect.deleteProperty(window, "desktopBridge");
    });

    it("opens that pull request's tab in the right panel on a plain click, by default", async () => {
      await renderOverview();

      openLine(130);

      await expectOpenedAt("panel", 130);
      expect(useDiffStore.getState().getRightPanelVisible(thread.workspace_id, thread.id)).toBe(true);
    });

    it("lists every place that pull request can open when its row is right-clicked, and opens the one chosen", async () => {
      await renderOverview();

      fireEvent.contextMenu(line(130));
      const menu = screen.getByRole("menu");
      expect(within(menu).getAllByRole("menuitem").map((row) => row.textContent?.replace(/Click|Ctrl|⌘|\+/g, ""))).toEqual([
        "Open in right panel",
        "Open in in-app Browser",
        "Open in system browser",
        "Copy link",
      ]);
      fireEvent.click(within(menu).getByRole("menuitem", { name: /Open in system browser/ }));

      await expectOpenedAt("system", 130);
    });

    it("opens that pull request on GitHub in the in-app Browser on Ctrl+click, by default", async () => {
      await renderOverview();

      openLine(124, { ctrlKey: true });

      await expectOpenedAt("browser", 124);
      expect(openedTab()).not.toBe("pull-request:o/r#124");
    });

    it.each(["panel", "browser", "system"] as const)("sends a plain click to %s when the Click setting says so", async (click) => {
      useLinks({ click, modifiedClick: click === "system" ? "panel" : "system" });
      await renderOverview();

      openLine(124);

      await expectOpenedAt(click, 124);
    });

    it.each(["panel", "browser", "system"] as const)("sends a Ctrl+click to %s when the modified-click setting says so", async (modifiedClick) => {
      useLinks({ click: modifiedClick === "system" ? "panel" : "system", modifiedClick });
      await renderOverview();

      openLine(124, { ctrlKey: true });

      await expectOpenedAt(modifiedClick, 124);
    });
  });
});
