import {
  createMockChecksStatus,
  createMockLinkChecks,
  createMockThread,
  createMockThreadPullRequest,
  createMockWorkspace,
} from "@mcode/contracts/testing";
import { mockTransport } from "@/__tests__/mocks/transport";
import { ThreadOverview } from "@/components/chat/ThreadOverview";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { useOverviewStore } from "@/stores/overviewStore";
import { createEmptyThreadRecord } from "@/stores/thread-record";
import { useThreadStore } from "@/stores/threadStore";
import { pushEmitter } from "@/transport/ws-transport";
import { startPushListeners, stopPushListeners } from "@/transport/ws-events";
import { act, cleanup, render, within } from "@testing-library/react";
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
});
