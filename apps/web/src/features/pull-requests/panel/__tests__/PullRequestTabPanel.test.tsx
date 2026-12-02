import type { ThreadPullRequest } from "@mcode/contracts/models/thread-pull-request";
import type { PullRequestGetResult, PullRequestResolveResult } from "@mcode/contracts/pull-requests";
import { createMockThread, createMockThreadPullRequest } from "@mcode/contracts/testing";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockTransport } from "@/__tests__/mocks/transport";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { PULL_REQUEST_LIST_TAB_ID, useDiffStore } from "@/stores/diffStore";
import { useToastStore } from "@/stores/toastStore";
import { createDetailGetResult, createPullRequestDetail, createResolveResult } from "../../__tests__/fixtures";
import { getPullRequestDetailKey, usePullRequestDetailStore } from "../../state/pullRequestDetailStore";
import { usePullRequestStore } from "../../state/pullRequestStore";
import { PullRequestTabPanel } from "../PullRequestTabPanel";
import { usePullRequestPanelStore } from "../pullRequestPanelStore";

vi.mock("@/transport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/transport")>()),
  getTransport: () => mockTransport,
}));

const WORKSPACE_ID = "ws-1";
const THREAD_ID = "thread-1";
const ENTRY_ID = "mzeey-empire/mcode#42";

const getResource = vi.mocked(mockTransport.getPullRequestResource);
const resolvePullRequest = vi.mocked(mockTransport.resolvePullRequest);

function answerReads(result: PullRequestGetResult = createDetailGetResult()): void {
  getResource.mockImplementation(async (request) => {
    if (request.resource === "detail") return result;
    return { ok: false, error: { code: "remote_unavailable", message: "Not under test" } };
  });
}

function renderTab(entryId: string = ENTRY_ID) {
  return render(
    <TooltipProvider>
      <PullRequestTabPanel workspaceId={WORKSPACE_ID} threadId={THREAD_ID} entryId={entryId} />
    </TooltipProvider>,
  );
}

describe("PullRequestTabPanel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    usePullRequestPanelStore.setState({ resolutions: {}, lists: {} });
    usePullRequestDetailStore.setState({ entries: {}, surfaces: {} });
    usePullRequestStore.getState().reset();
    useDiffStore.setState({ rightPanelByThread: {}, rightPanelFallbackByWorkspace: {} });
    useWorkspaceStore.setState({
      threads: [
        createMockThread({
          id: THREAD_ID,
          workspace_id: WORKSPACE_ID,
          pull_requests: [createMockThreadPullRequest({ number: 42, repository: "Mzeey-Empire/mcode" })],
        }),
      ],
    });
    vi.mocked(mockTransport.getPullRequestCapabilities).mockResolvedValue({ ok: false, error: { code: "remote_unavailable", message: "Not under test" } });
    resolvePullRequest.mockResolvedValue(createResolveResult());
    answerReads();
  });

  afterEach(() => {
    cleanup();
  });

  it("names the pull request while the lookup runs, then shows the detail the lookup opened", async () => {
    let finishLookup!: (result: PullRequestResolveResult) => void;
    resolvePullRequest.mockImplementation(() => new Promise((resolve) => { finishLookup = resolve; }));
    renderTab();

    expect(screen.getByText("Mzeey-Empire/mcode")).toBeVisible();
    expect(screen.getByText("#42")).toBeVisible();
    expect(screen.getByLabelText("Loading pull request detail")).toBeVisible();
    expect(getResource).not.toHaveBeenCalled();

    await act(async () => finishLookup(createResolveResult()));

    expect(await screen.findByRole("link", { name: /Keep pull request state legible/ })).toBeVisible();
    expect(screen.getByRole("tablist", { name: "Pull request detail views" })).toBeVisible();
    expect(resolvePullRequest).toHaveBeenCalledWith(expect.objectContaining({ owner: "mzeey-empire", repository: "mcode", number: 42 }));
  });

  it("shows Unavailable when the lookup fails, and Retry reaches the loaded view", async () => {
    const user = userEvent.setup();
    resolvePullRequest.mockResolvedValueOnce({ ok: false, error: { code: "not_found", message: "No access to this repository." } });
    renderTab();

    expect(await screen.findByText("Can’t open Mzeey-Empire/mcode#42")).toBeVisible();
    expect(screen.getByText("No access to this repository.")).toBeVisible();
    expect(screen.getByRole("link", { name: "Open on GitHub" })).toHaveAttribute("href", "https://github.com/Mzeey-Empire/mcode/pull/42");
    expect(getResource).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Retry" }));

    expect(await screen.findByRole("tablist", { name: "Pull request detail views" })).toBeVisible();
    expect(screen.queryByText(/Can’t open/)).not.toBeInTheDocument();
  });

  it("shows Unavailable when the detail read fails after a good lookup, and Retry reaches the loaded view", async () => {
    const user = userEvent.setup();
    getResource.mockResolvedValueOnce({ ok: false, error: { code: "remote_unavailable", message: "GitHub is unreachable." } });
    renderTab();

    expect(await screen.findByText("GitHub is unreachable.")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Retry" }));

    expect(await screen.findByRole("tablist", { name: "Pull request detail views" })).toBeVisible();
  });

  it("goes back to the list tab from the header's Back to Pull requests", async () => {
    const user = userEvent.setup();
    useDiffStore.getState().openPullRequestTab(WORKSPACE_ID, THREAD_ID, ENTRY_ID);
    renderTab();

    await user.click(await screen.findByRole("button", { name: "Back to Pull requests" }));

    expect(useDiffStore.getState().rightPanelByThread[THREAD_ID]?.activeTabId).toBe(PULL_REQUEST_LIST_TAB_ID);
  });

  it("renders a merged pull request from a deleted fork with its details and no checkout command", async () => {
    const detail = createPullRequestDetail({
      state: "merged",
      mergedAt: "2026-07-11T11:54:00.000Z",
      closedAt: "2026-07-11T11:54:00.000Z",
      head: { owner: null, repository: null, name: "feature/pr-detail", oid: "a".repeat(40) },
    });
    resolvePullRequest.mockResolvedValue(createResolveResult(detail));
    answerReads(createDetailGetResult(detail));
    renderTab();

    expect(await screen.findByText("Fork deleted")).toBeVisible();
    expect(screen.queryByText(/gh pr checkout/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Can’t open/)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/Head branch/)).not.toBeInTheDocument();
  });

  function holdScreenRead(number: number, held: PullRequestGetResult) {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    getResource.mockImplementation(async (request) => {
      if (request.resource !== "detail") return { ok: false, error: { code: "remote_unavailable", message: "Not under test" } };
      if (request.identity.number !== number) return createDetailGetResult();
      await gate;
      return held;
    });
    return release;
  }

  it("reads the same pull request for the panel and the screen without either cancelling the other", async () => {
    const detail = createPullRequestDetail();
    const key = getPullRequestDetailKey(detail.identity);
    const release = holdScreenRead(42, createDetailGetResult(detail));
    usePullRequestDetailStore.getState().open("screen", detail.identity);
    void usePullRequestDetailStore.getState().loadDetail(key);
    const { unmount } = renderTab();
    await waitFor(() => expect(usePullRequestDetailStore.getState().surfaces).toEqual({ screen: key, [`thread:${THREAD_ID}`]: key }));

    unmount();
    expect(usePullRequestDetailStore.getState().surfaces).toEqual({ screen: key });
    expect(mockTransport.cancelPullRequestOperation).not.toHaveBeenCalled();

    await act(async () => release());
    await waitFor(() => expect(usePullRequestDetailStore.getState().entries[key]?.detail?.title).toBe(detail.title));
  });

  it("shows a different pull request in the panel than the screen shows, and the panel leaving never cancels the screen's read", async () => {
    const screenDetail = createPullRequestDetail({
      identity: { ...createPullRequestDetail().identity, number: 7 },
      title: "Another change",
    });
    const panelKey = getPullRequestDetailKey(createPullRequestDetail().identity);
    const screenKey = getPullRequestDetailKey(screenDetail.identity);
    const release = holdScreenRead(7, createDetailGetResult(screenDetail));
    usePullRequestDetailStore.getState().open("screen", screenDetail.identity);
    void usePullRequestDetailStore.getState().loadDetail(screenKey);
    const { unmount } = renderTab();
    await screen.findByRole("tablist", { name: "Pull request detail views" });
    expect(usePullRequestDetailStore.getState().surfaces).toEqual({ screen: screenKey, [`thread:${THREAD_ID}`]: panelKey });

    unmount();
    expect(usePullRequestDetailStore.getState().surfaces).toEqual({ screen: screenKey });
    expect(mockTransport.cancelPullRequestOperation).not.toHaveBeenCalled();

    await act(async () => release());
    await waitFor(() => expect(usePullRequestDetailStore.getState().entries[screenKey]?.detail?.title).toBe("Another change"));
  });

  describe("linking from the tab", () => {
    const unlinkThreadPullRequest = vi.mocked(mockTransport.unlinkThreadPullRequest);
    const linkThreadPullRequest = vi.mocked(mockTransport.linkThreadPullRequest);
    const heldNumbers = () => useWorkspaceStore.getState().threads[0]?.pull_requests.map((link) => link.number);

    function holdLinks(links: ReturnType<typeof createMockThreadPullRequest>[]): void {
      useWorkspaceStore.setState({ threads: [createMockThread({ id: THREAD_ID, workspace_id: WORKSPACE_ID, pull_requests: links })] });
    }

    it("shows Unlink beside Retry and Open on GitHub while the lookup fails, and Unlink removes the link", async () => {
      const user = userEvent.setup();
      unlinkThreadPullRequest.mockResolvedValue({ outcome: "wasLinked" });
      resolvePullRequest.mockResolvedValue({ ok: false, error: { code: "not_found", message: "No access to this repository." } });
      renderTab();

      const row = (await screen.findByRole("button", { name: "Retry" })).parentElement as HTMLElement;
      expect([...row.querySelectorAll("button, a")].map((control) => control.textContent)).toEqual(["Retry", "Open on GitHub", "Unlink"]);
      expect(within(row).getByRole("link", { name: "Open on GitHub" })).toHaveAttribute("href", "https://github.com/Mzeey-Empire/mcode/pull/42");

      await user.click(within(row).getByRole("button", { name: "Unlink" }));

      expect(unlinkThreadPullRequest).toHaveBeenCalledWith(THREAD_ID, 42);
      expect(heldNumbers()).toEqual([]);
      expect(screen.queryByRole("button", { name: "Unlink" })).not.toBeInTheDocument();
    });

    it("shows Unlink in the unavailable state of a failed detail read too", async () => {
      getResource.mockResolvedValue({ ok: false, error: { code: "remote_unavailable", message: "GitHub is unreachable." } });
      renderTab();

      expect(await screen.findByText("GitHub is unreachable.")).toBeVisible();
      expect(screen.getByRole("button", { name: "Unlink" })).toBeVisible();
    });

    it("shows no Unlink on an unavailable pull request the thread does not link", async () => {
      holdLinks([]);
      resolvePullRequest.mockResolvedValue({ ok: false, error: { code: "not_found", message: "No access to this repository." } });
      renderTab();

      expect(await screen.findByRole("button", { name: "Retry" })).toBeVisible();
      expect(screen.queryByRole("button", { name: "Unlink" })).not.toBeInTheDocument();
    });

    it("unlinks from the tab's menu", async () => {
      const user = userEvent.setup();
      unlinkThreadPullRequest.mockResolvedValue({ outcome: "wasLinked" });
      renderTab();
      await user.click(await screen.findByRole("button", { name: "Pull request actions" }));

      await user.click(await screen.findByRole("menuitem", { name: "Unlink from this thread" }));

      expect(unlinkThreadPullRequest).toHaveBeenCalledWith(THREAD_ID, 42);
      expect(heldNumbers()).toEqual([]);
    });

    it("offers Link to thread on an unlinked pull request, links it, and then offers Unlink", async () => {
      const user = userEvent.setup();
      holdLinks([]);
      linkThreadPullRequest.mockResolvedValue({
        outcome: "linked",
        link: createMockThreadPullRequest({ number: 42, repository: "mzeey-empire/mcode", source: "manual", linkVersion: "g1" }),
      });
      renderTab();

      await user.click(await screen.findByRole("button", { name: "Link to thread" }));

      expect(linkThreadPullRequest).toHaveBeenCalledWith(THREAD_ID, "https://github.com/mzeey-empire/mcode/pull/42");
      await waitFor(() => expect(heldNumbers()).toEqual([42]));
      expect(screen.queryByRole("button", { name: "Link to thread" })).not.toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Pull request actions" }));
      expect(await screen.findByRole("menuitem", { name: "Unlink from this thread" })).toBeVisible();
    });

    it("says why Link to thread was refused beside the button", async () => {
      const user = userEvent.setup();
      holdLinks([]);
      linkThreadPullRequest.mockResolvedValue({ outcome: "otherRepository", reason: "PR must belong to the workspace repository (acme/app)." });
      renderTab();

      await user.click(await screen.findByRole("button", { name: "Link to thread" }));

      expect(await screen.findByText("Another repository")).toBeVisible();
      expect(heldNumbers()).toEqual([]);
      expect(screen.getByRole("button", { name: "Link to thread" })).toBeEnabled();
    });

    it("offers no link action on another repository's pull request, and says why", async () => {
      const user = userEvent.setup();
      holdLinks([createMockThreadPullRequest({ number: 7, repository: "acme/app" })]);
      renderTab();

      await screen.findByRole("tablist", { name: "Pull request detail views" });
      expect(screen.getByText("Another repository")).toBeVisible();
      expect(screen.queryByRole("button", { name: "Link to thread" })).not.toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Pull request actions" }));
      await screen.findByRole("menuitem", { name: "Copy link" });
      expect(screen.queryByRole("menuitem", { name: /this thread/ })).not.toBeInTheDocument();
    });
  });

  describe("watching from the tab", () => {
    const watchThreadPullRequest = vi.mocked(mockTransport.watchThreadPullRequest);
    const unwatchThreadPullRequest = vi.mocked(mockTransport.unwatchThreadPullRequest);
    const WATCHING: NonNullable<ThreadPullRequest["watch"]> = {
      until: "checks", startedAt: "2026-12-01T10:00:00.000Z", endedReason: null, terminalNoticePending: false,
    };
    const ENDED_PENDING: NonNullable<ThreadPullRequest["watch"]> = { ...WATCHING, endedReason: "until-reached", terminalNoticePending: true };
    const eye = () => screen.queryByRole("button", { name: "Stop watching" });
    const heldLinkNumbers = () => useWorkspaceStore.getState().threads[0]?.pull_requests.map((link) => link.number);

    function holdLinks(links: ThreadPullRequest[]): void {
      useWorkspaceStore.setState({ threads: [createMockThread({ id: THREAD_ID, workspace_id: WORKSPACE_ID, pull_requests: links })] });
    }

    /** The thread's links as they stand when the tab opens, for example after a reconnect. */
    function publishInitial(overrides: Partial<ThreadPullRequest>): void {
      holdLinks([createMockThreadPullRequest({ number: 42, repository: "Mzeey-Empire/mcode", ...overrides })]);
    }

    /** The server publishing the thread's links, as it does whenever a watch starts, ends, is delivered or cancelled. */
    function publish(overrides: Partial<ThreadPullRequest>): void {
      act(() => {
        useWorkspaceStore.getState().applyThreadPullRequests(THREAD_ID, [
          createMockThreadPullRequest({ number: 42, repository: "Mzeey-Empire/mcode", ...overrides }),
        ]);
      });
    }

    async function openMenu(user: ReturnType<typeof userEvent.setup>): Promise<void> {
      await user.click(await screen.findByRole("button", { name: "Pull request actions" }));
    }

    beforeEach(() => {
      watchThreadPullRequest.mockResolvedValue({ outcome: "watching" });
      unwatchThreadPullRequest.mockResolvedValue({ outcome: "wasWatching" });
      useToastStore.setState({ toasts: [] });
    });

    it("starts a watch from More, then shows the eye once the server publishes it, and the eye cancels it", async () => {
      const user = userEvent.setup();
      renderTab();
      await openMenu(user);

      await user.click(await screen.findByRole("menuitem", { name: "Watch with agent" }));

      expect(watchThreadPullRequest).toHaveBeenCalledWith(THREAD_ID, 42);
      expect(eye()).not.toBeInTheDocument();
      publish({ watch: WATCHING });
      const stop = await screen.findByRole("button", { name: "Stop watching" });
      await user.hover(stop);
      expect(await screen.findByText("Watching: checks and reviews wake the agent. Click to stop")).toBeVisible();

      await user.click(stop);

      expect(unwatchThreadPullRequest).toHaveBeenCalledWith(THREAD_ID, 42);
      publish({ watch: { ...WATCHING, endedReason: "unwatched" } });
      await waitFor(() => expect(eye()).not.toBeInTheDocument());
      expect(heldLinkNumbers()).toEqual([42]);
    });

    it("offers Stop watching in More, not Watch with agent, while the eye is on", async () => {
      const user = userEvent.setup();
      publishInitial({ watch: WATCHING });
      renderTab();
      await openMenu(user);

      expect(await screen.findByRole("menuitem", { name: "Stop watching" })).toBeVisible();
      expect(screen.queryByRole("menuitem", { name: "Watch with agent" })).not.toBeInTheDocument();

      await user.click(screen.getByRole("menuitem", { name: "Stop watching" }));

      expect(unwatchThreadPullRequest).toHaveBeenCalledWith(THREAD_ID, 42);
    });

    it.each([
      ["open", "open" as const],
      ["draft", "draft" as const],
    ])("offers Watch with agent on a %s pull request whose watch ended, with no eye", async (_label, state) => {
      const user = userEvent.setup();
      publishInitial({ state, watch: { ...WATCHING, endedReason: "checks-stalled" } });
      renderTab();
      await openMenu(user);

      expect(await screen.findByRole("menuitem", { name: "Watch with agent" })).toBeVisible();
      expect(eye()).not.toBeInTheDocument();
    });

    it("keeps the eye on for a completed watch whose notice is still pending, even after the pull request closed, and cancels it", async () => {
      const user = userEvent.setup();
      publishInitial({ state: "closed", watch: ENDED_PENDING });
      renderTab();

      const stop = await screen.findByRole("button", { name: "Stop watching" });
      await openMenu(user);
      expect(await screen.findByRole("menuitem", { name: "Stop watching" })).toBeVisible();
      expect(screen.queryByRole("menuitem", { name: "Watch with agent" })).not.toBeInTheDocument();
      await user.keyboard("{Escape}");
      await user.click(stop);

      expect(unwatchThreadPullRequest).toHaveBeenCalledWith(THREAD_ID, 42);
      publish({ state: "closed", watch: { ...ENDED_PENDING, terminalNoticePending: false } });
      await waitFor(() => expect(eye()).not.toBeInTheDocument());
      expect(heldLinkNumbers()).toEqual([42]);
    });

    it("turns the eye off once the pending notice is delivered, and then offers Watch with agent again", async () => {
      const user = userEvent.setup();
      publishInitial({ state: "open", watch: ENDED_PENDING });
      renderTab();
      expect(await screen.findByRole("button", { name: "Stop watching" })).toBeVisible();

      publish({ state: "open", watch: { ...ENDED_PENDING, terminalNoticePending: false } });

      await waitFor(() => expect(eye()).not.toBeInTheDocument());
      await openMenu(user);
      expect(await screen.findByRole("menuitem", { name: "Watch with agent" })).toBeVisible();
    });

    it("keeps the eye on while a second notice stays pending after the first is delivered", async () => {
      publishInitial({ state: "open", watch: ENDED_PENDING });
      renderTab();
      await screen.findByRole("button", { name: "Stop watching" });

      // The server derives the flag from every pending notice of the link, so delivering one leaves it true.
      publish({ state: "open", watch: { ...ENDED_PENDING, startedAt: "2026-12-01T11:00:00.000Z" } });
      expect(eye()).toBeVisible();

      publish({ state: "open", watch: { ...ENDED_PENDING, terminalNoticePending: false } });
      await waitFor(() => expect(eye()).not.toBeInTheDocument());
    });

    it("shows no eye and offers no watch once a merge ended the watch", async () => {
      const user = userEvent.setup();
      publishInitial({ state: "merged", watch: { ...WATCHING, endedReason: "merged" } });
      renderTab();
      await openMenu(user);

      await screen.findByRole("menuitem", { name: "Unlink from this thread" });
      expect(eye()).not.toBeInTheDocument();
      expect(screen.queryByRole("menuitem", { name: /watch/i })).not.toBeInTheDocument();
    });

    it("offers no watch for a pull request the thread does not link or one in another repository", async () => {
      const user = userEvent.setup();
      holdLinks([]);
      const { unmount } = renderTab();
      await openMenu(user);
      await screen.findByRole("menuitem", { name: "Link to this thread" });
      expect(screen.queryByRole("menuitem", { name: /watch/i })).not.toBeInTheDocument();
      unmount();

      holdLinks([createMockThreadPullRequest({ number: 7, repository: "acme/app", watch: WATCHING })]);
      renderTab();
      await openMenu(user);
      await screen.findByRole("menuitem", { name: "Copy link" });
      expect(screen.queryByRole("menuitem", { name: /watch/i })).not.toBeInTheDocument();
      expect(eye()).not.toBeInTheDocument();
    });

    it("says why a start began no watch, and says when the link is gone or the server failed", async () => {
      const user = userEvent.setup();
      renderTab();
      const titles = () => useToastStore.getState().toasts.map((toast) => [toast.kind, toast.title, toast.meta]);

      watchThreadPullRequest.mockResolvedValueOnce({ outcome: "until-reached" });
      await openMenu(user);
      await user.click(await screen.findByRole("menuitem", { name: "Watch with agent" }));
      await waitFor(() => expect(titles()).toEqual([["info", "Not watching #42", "Its checks already finished."]]));

      useToastStore.setState({ toasts: [] });
      watchThreadPullRequest.mockResolvedValueOnce({ outcome: "notLinked" });
      await openMenu(user);
      await user.click(await screen.findByRole("menuitem", { name: "Watch with agent" }));
      await waitFor(() => expect(titles()).toEqual([["failed", "Couldn’t watch #42", "It is no longer linked to this thread."]]));

      useToastStore.setState({ toasts: [] });
      watchThreadPullRequest.mockRejectedValueOnce(new Error("Socket closed."));
      await openMenu(user);
      await user.click(await screen.findByRole("menuitem", { name: "Watch with agent" }));
      await waitFor(() => expect(titles()).toEqual([["failed", "Couldn’t watch #42", "Socket closed."]]));
    });

    it("keeps the eye when cancelling fails, and says so", async () => {
      const user = userEvent.setup();
      publishInitial({ watch: WATCHING });
      unwatchThreadPullRequest.mockRejectedValueOnce(new Error("Socket closed."));
      renderTab();

      await user.click(await screen.findByRole("button", { name: "Stop watching" }));

      await waitFor(() => expect(useToastStore.getState().toasts.map((toast) => toast.title)).toEqual(["Couldn’t stop watching #42"]));
      expect(eye()).toBeVisible();
    });
  });
});
