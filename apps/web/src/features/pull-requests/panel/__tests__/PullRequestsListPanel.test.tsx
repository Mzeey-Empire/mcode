import type { ThreadChecks } from "@mcode/contracts/github";
import type { ThreadPullRequest } from "@mcode/contracts/models/thread-pull-request";
import {
  createMockChecksStatus,
  createMockLinkChecks,
  createMockPullRequestStackMembership,
  createMockThread,
  createMockThreadPullRequest,
} from "@mcode/contracts/testing";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockTransport } from "@/__tests__/mocks/transport";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { useDiffStore } from "@/stores/diffStore";
import { usePullRequestStackStore } from "../../stacks/pullRequestStackStore";
import { PullRequestsListPanel } from "../PullRequestsListPanel";
import { usePullRequestPanelStore } from "../pullRequestPanelStore";

vi.mock("@/transport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/transport")>()),
  getTransport: () => mockTransport,
}));

const WORKSPACE_ID = "ws-1";
const THREAD_ID = "thread-1";
const checkStatus = vi.mocked(mockTransport.checkStatus);
const readStacks = vi.mocked(mockTransport.readPullRequestStacks);

const link = (overrides: Partial<ThreadPullRequest>): ThreadPullRequest =>
  createMockThreadPullRequest({ repository: "acme/app", linkVersion: "g1", baseBranch: "main", ...overrides });

const LINKS: ThreadPullRequest[] = [
  link({ number: 42, title: "Cache the lookup", headBranch: "feat/cache" }),
  link({ number: 43, title: "Hotfix the build", headBranch: "hotfix/build", baseBranch: "release/2.0" }),
  link({ number: 44, state: "merged", title: "Older change", headBranch: "feat/old" }),
  link({ number: 45, state: "unresolved", title: null, repository: null, linkVersion: null, baseBranch: null }),
];

function answerWithChecks(): void {
  checkStatus.mockImplementation(async (threadId): Promise<ThreadChecks> => ({
    threadId,
    links: [
      createMockLinkChecks({ prNumber: 42, checks: createMockChecksStatus({ failing: 1, passing: 2 }) }),
      createMockLinkChecks({ prNumber: 43, checks: createMockChecksStatus({ passing: 4 }) }),
    ],
  }));
}

function renderList() {
  return render(
    <TooltipProvider>
      <PullRequestsListPanel workspaceId={WORKSPACE_ID} threadId={THREAD_ID} />
    </TooltipProvider>,
  );
}

function rowIds(): Array<string | null> {
  return [...document.querySelectorAll("[data-pull-request-row]")].map((row) => row.getAttribute("data-pull-request-row"));
}

describe("PullRequestsListPanel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    usePullRequestPanelStore.setState({ resolutions: {}, lists: {} });
    usePullRequestStackStore.setState({ byThread: {}, asked: {} });
    readStacks.mockResolvedValue({ ok: true, stacks: [] });
    useDiffStore.setState({ rightPanelByThread: {}, rightPanelFallbackByWorkspace: {} });
    useWorkspaceStore.setState({
      linkChecks: {},
      threads: [createMockThread({ id: THREAD_ID, workspace_id: WORKSPACE_ID, base_branch: "main", pull_requests: LINKS })],
    });
    answerWithChecks();
  });

  afterEach(() => {
    cleanup();
  });

  it("lists failing checks first, then the shared rank, with one shared check element per open row", async () => {
    renderList();

    await act(async () => {});
    // Without checks the newer pull request leads; the failing one only leads because its checks failed.
    expect(rowIds()).toEqual(["acme/app#42", "acme/app#43", "acme/app#44"]);
    const failing = within(document.querySelector('[data-pull-request-row="acme/app#42"]') as HTMLElement);
    expect(failing.getByRole("img", { name: "1 failing · 2 passing" })).toBeVisible();
    const merged = within(document.querySelector('[data-pull-request-row="acme/app#44"]') as HTMLElement);
    expect(merged.queryByTestId("pull-request-check-summary")).not.toBeInTheDocument();
  });

  it("omits the base branch the thread started from and names any other", async () => {
    renderList();
    await act(async () => {});

    const other = within(document.querySelector('[data-pull-request-row="acme/app#43"]') as HTMLElement);
    expect(other.getByLabelText("Base branch release/2.0")).toBeVisible();
    const plain = within(document.querySelector('[data-pull-request-row="acme/app#42"]') as HTMLElement);
    expect(plain.queryByLabelText(/Base branch/)).not.toBeInTheDocument();
    expect(plain.getByText("feat/cache")).toBeVisible();
  });

  it("marks only the rows whose watch is active or whose terminal notice is pending", async () => {
    const watch = { until: "checks" as const, startedAt: "2026-12-01T10:00:00.000Z", endedReason: null, terminalNoticePending: false };
    useWorkspaceStore.setState({
      threads: [createMockThread({ id: THREAD_ID, workspace_id: WORKSPACE_ID, base_branch: "main", pull_requests: [
        link({ number: 42, title: "Cache the lookup", headBranch: "feat/cache", watch }),
        link({ number: 43, title: "Hotfix the build", headBranch: "hotfix/build", watch: { ...watch, endedReason: "until-reached", terminalNoticePending: true } }),
        link({ number: 44, title: "Older change", headBranch: "feat/old", watch: { ...watch, endedReason: "checks-stalled" } }),
      ] })],
    });
    renderList();
    await act(async () => {});

    const marked = (number: number) => within(document.querySelector(`[data-pull-request-row="acme/app#${number}"]`) as HTMLElement).queryByRole("img", { name: "Watching" });
    expect(marked(42)).toBeVisible();
    expect(marked(43)).toBeVisible();
    expect(marked(44)).toBeNull();
  });

  it("opens a pull request's own tab from its row", async () => {
    const user = userEvent.setup();
    renderList();
    await act(async () => {});

    await user.click(screen.getByRole("button", { name: /Cache the lookup/ }));

    const panel = useDiffStore.getState().rightPanelByThread[THREAD_ID];
    expect(panel?.activeTabId).toBe("pull-request:acme/app#42");
  });

  it("shows a link made by number alone as Unknown repository and opens nothing from it", async () => {
    const user = userEvent.setup();
    renderList();
    await act(async () => {});

    const row = screen.getByLabelText("#45, unknown repository, linked by number only");
    expect(within(row).getByText("Unknown repository")).toBeVisible();
    await user.click(row);
    expect(useDiffStore.getState().rightPanelByThread[THREAD_ID]).toBeUndefined();
  });

  it("shows Loading on the first read only, then the rows", async () => {
    let finish!: (checks: ThreadChecks) => void;
    checkStatus.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    renderList();

    expect(screen.getByLabelText("Loading pull requests")).toBeVisible();
    expect(rowIds()).toEqual([]);

    await act(async () => finish({ threadId: THREAD_ID, links: [] }));
    expect(screen.queryByLabelText("Loading pull requests")).not.toBeInTheDocument();
    expect(rowIds()).toEqual(["acme/app#43", "acme/app#42", "acme/app#44"]);
  });

  it("keeps its rows and says Couldn’t refresh when a read fails, and Retry restores the checks", async () => {
    const user = userEvent.setup();
    checkStatus.mockRejectedValueOnce(new Error("offline"));
    renderList();

    expect(await screen.findByText("Couldn’t refresh")).toBeVisible();
    expect(rowIds()).toEqual(["acme/app#43", "acme/app#42", "acme/app#44"]);
    expect(screen.queryByTestId("pull-request-check-summary")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Retry" }));

    expect(await screen.findAllByTestId("pull-request-check-summary")).toHaveLength(2);
    expect(screen.queryByText(/Couldn’t refresh/)).not.toBeInTheDocument();
    expect(rowIds()).toEqual(["acme/app#42", "acme/app#43", "acme/app#44"]);
  });

  it("does not touch any pull request tab's lookup when its own read fails", async () => {
    const lookup = { status: "failed", message: "No access." } as const;
    usePullRequestPanelStore.setState({ resolutions: { "acme/app#42": lookup } });
    checkStatus.mockRejectedValueOnce(new Error("offline"));
    renderList();

    expect(await screen.findByText("Couldn’t refresh")).toBeVisible();
    expect(usePullRequestPanelStore.getState().resolutions).toEqual({ "acme/app#42": lookup });
  });

  it("says so when the thread has no linked pull requests", async () => {
    useWorkspaceStore.setState({ threads: [createMockThread({ id: THREAD_ID, workspace_id: WORKSPACE_ID, pull_requests: [] })] });
    renderList();
    await act(async () => {});

    expect(screen.getByTestId("pull-requests-empty")).toHaveTextContent("No pull requests are linked to this thread.");
  });
  describe("stacks", () => {
    function setLinks(links: ThreadPullRequest[]): void {
      useWorkspaceStore.setState({
        threads: [createMockThread({ id: THREAD_ID, workspace_id: WORKSPACE_ID, base_branch: "main", pull_requests: links })],
      });
    }

    function rowFor(number: number): HTMLElement {
      return document.querySelector(`[data-pull-request-row="acme/app#${number}"]`) as HTMLElement;
    }

    it("nests a GitHub stack bottom first and names the pull request each row sits on", async () => {
      setLinks([link({ number: 42, title: "Top" }), link({ number: 43, title: "Bottom" })]);
      readStacks.mockResolvedValue({
        ok: true,
        stacks: [{ owner: "acme", repository: "app", stack: createMockPullRequestStackMembership([43, 42]) }],
      });
      renderList();

      expect(await within(await screen.findByRole("button", { name: /Top/ })).findByLabelText("Stacked on #43")).toBeVisible();
      expect(rowIds()).toEqual(["acme/app#43", "acme/app#42"]);
      expect(within(rowFor(43)).queryByLabelText(/Stacked on/)).not.toBeInTheDocument();
      expect(rowFor(42).style.paddingInlineStart).toContain("2rem");
      expect(rowFor(43).style.paddingInlineStart).toBe("");
    });

    it("names an unlinked member below without adding a row or a link for it", async () => {
      setLinks([link({ number: 42, title: "Top" })]);
      readStacks.mockResolvedValue({
        ok: true,
        stacks: [{ owner: "acme", repository: "app", stack: createMockPullRequestStackMembership([41, 42]) }],
      });
      renderList();

      expect(await screen.findByLabelText("Stacked on #41")).toBeVisible();
      expect(rowIds()).toEqual(["acme/app#42"]);
      expect(useWorkspaceStore.getState().threads[0]?.pull_requests).toHaveLength(1);
    });

    it("derives the chain from complete refs when GitHub reports no stack", async () => {
      setLinks([
        link({ number: 51, title: "Second", headRepository: "acme/app", headBranch: "feat/b", baseBranch: "feat/a" }),
        link({ number: 50, title: "First", headRepository: "acme/app", headBranch: "feat/a", baseBranch: "main" }),
      ]);
      renderList();

      expect(await screen.findByLabelText("Stacked on #50")).toBeVisible();
      expect(rowIds()).toEqual(["acme/app#50", "acme/app#51"]);
    });

    it("does not chain pull requests whose refs are incomplete or ambiguous", async () => {
      setLinks([
        link({ number: 60, title: "A", headRepository: "acme/app", headBranch: "feat/a", baseBranch: "main" }),
        link({ number: 61, title: "B", headRepository: "acme/app", headBranch: "feat/b", baseBranch: "feat/a" }),
        link({ number: 62, title: "C", headRepository: "acme/app", headBranch: "feat/c", baseBranch: "feat/a" }),
        link({ number: 63, title: "D", headRepository: null, headBranch: "feat/d", baseBranch: "feat/c" }),
      ]);
      renderList();
      await act(async () => {});

      expect(screen.queryByLabelText(/Stacked on/)).not.toBeInTheDocument();
      expect(rowIds()).toEqual(["acme/app#63", "acme/app#62", "acme/app#61", "acme/app#60"]);
    });
  });
});
