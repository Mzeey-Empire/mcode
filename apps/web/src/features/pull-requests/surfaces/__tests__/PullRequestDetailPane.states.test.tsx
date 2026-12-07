import { createMockPullRequestChecks } from "@mcode/contracts/testing";
import type { PullRequestCapabilities, PullRequestCapabilitiesResult, PullRequestDetail, PullRequestGetResult } from "@mcode/contracts/pull-requests";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockTransport } from "@/__tests__/mocks/transport";
import { getPullRequestDetailKey, usePullRequestDetailStore } from "@/features/pull-requests/state/pullRequestDetailStore";
import { usePullRequestMutationStore } from "@/features/pull-requests/state/pullRequestMutationStore";
import { usePullRequestStore } from "@/features/pull-requests/state/pullRequestStore";
import type { PullRequestMutationTransport } from "@/transport/pull-request-mutations";
import type { PullRequestTransport } from "@/transport/pull-requests";
import { createDetailGetResult, createPullRequestDetail, createPullRequestMergeState, pullRequestFreshness } from "../../__tests__/fixtures";
import { MERGE_DOUBLE_CLICK_MS } from "../../hooks/useMergeArming";
import { STALE_ACTION_REASON } from "../PullRequestLifecycleActions";

vi.mock("@/transport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/transport")>()),
  getTransport: () => mockTransport,
}));

vi.mock("../PullRequestCode", () => ({
  PullRequestCode: () => <div data-testid="pull-request-code-panel" />,
}));

import { PullRequestDetailPane } from "../PullRequestDetailPane";

const THREAD_ID = "thread-1";
const OLD_HEAD = "a".repeat(40);
const NEW_HEAD = "c".repeat(40);
const SIX_MINUTES_MS = 6 * 60_000;

const unavailableRead = { ok: false, error: { code: "remote_unavailable", message: "GitHub is unreachable." } } as const;

function capabilitiesResult(overrides: Partial<PullRequestCapabilities> = {}): PullRequestCapabilitiesResult {
  return {
    ok: true,
    viewer: { providerNodeId: "viewer-node", login: "octocat", avatarUrl: null, profileUrl: null },
    capabilities: {
      read: { allowed: true },
      teamRequests: { allowed: true },
      comment: { allowed: true },
      review: { allowed: true },
      readiness: { allowed: true },
      close: { allowed: true },
      merge: { allowed: true },
      reviewWorktree: { allowed: true },
      ...overrides,
    },
    fetchedAt: "2026-07-11T12:00:00.000Z",
    staleAt: "2099-07-11T12:00:30.000Z",
  };
}

function readTransport(detailResult: PullRequestGetResult): PullRequestTransport {
  return {
    getCapabilities: vi.fn().mockResolvedValue(capabilitiesResult()),
    list: vi.fn().mockResolvedValue({ ok: false }),
    get: vi.fn().mockImplementation(async (request) => {
      if (request.resource === "detail") return detailResult;
      if (request.resource === "checks") {
        return { ok: true, resource: "checks", items: [], nextCursor: null, ...pullRequestFreshness() };
      }
      if (request.resource === "comments") {
        return { ok: true, resource: "comments", items: [], nextCursor: null, ...pullRequestFreshness() };
      }
      return unavailableRead;
    }),
    timeline: vi.fn().mockResolvedValue({
      ok: true,
      lane: "initial",
      items: [],
      olderCursor: null,
      newerCursor: "timeline-end",
      hasMoreOlder: false,
      hasMoreNewer: false,
      ...pullRequestFreshness(),
    }),
    files: vi.fn().mockResolvedValue({ ok: false }),
    patch: vi.fn().mockResolvedValue({ ok: false }),
    cancel: vi.fn().mockResolvedValue({ ok: true, cancelled: true }),
  };
}

function mutationTransport(merge = vi.fn()): PullRequestMutationTransport {
  const unavailable = vi.fn().mockResolvedValue({ ok: false, error: { code: "remote_unavailable", message: "offline" } });
  return {
    postComment: unavailable,
    submitReview: unavailable,
    setReadiness: unavailable,
    close: unavailable,
    reopen: unavailable,
    setThreadResolved: unavailable,
    replyToThread: unavailable,
    merge,
    enableAutoMerge: unavailable,
    disableAutoMerge: unavailable,
    requestReview: unavailable,
    removeReviewRequest: unavailable,
    addLabel: unavailable,
    removeLabel: unavailable,
    mergeStack: unavailable,
  };
}

function renderPanePane(detail: PullRequestDetail, transport: PullRequestTransport, mutations = mutationTransport()) {
  usePullRequestDetailStore.getState().open(`thread:${THREAD_ID}`, detail.identity, transport);
  return render(
    <PullRequestDetailPane
      identityKey={getPullRequestDetailKey(detail.identity)}
      known={detail}
      placement="panel"
      ownRepository={`${detail.identity.owner}/${detail.identity.repository}`}
      threadId={THREAD_ID}
      isNarrow={false}
      onClose={vi.fn()}
      transport={transport}
      mutationTransport={mutations}
    />,
  );
}

describe("PullRequestDetailPane in the right panel", () => {
  beforeEach(() => {
    usePullRequestDetailStore.setState({ entries: {}, surfaces: {} });
    usePullRequestMutationStore.setState({ lanes: {}, commentDrafts: {} });
    usePullRequestStore.getState().reset();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("keeps the data on screen with its age and Retry when a refresh fails, then Retry returns to ready with the refreshed head and permissions", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const loadedAt = new Date("2026-07-11T12:00:00.000Z").getTime();
    vi.setSystemTime(loadedAt);
    const user = userEvent.setup();
    const detail = createPullRequestDetail({ head: { ...createPullRequestDetail().head, oid: OLD_HEAD }, mergeState: createPullRequestMergeState() });
    const key = getPullRequestDetailKey(detail.identity);
    const transport = readTransport(createDetailGetResult(detail, loadedAt));
    // The first permission read denies merge, so a pass through Retry can only enable it with the new answer.
    vi.mocked(transport.getCapabilities).mockResolvedValueOnce(capabilitiesResult({ merge: { allowed: false, reason: "forbidden" } }));
    const merge = vi.fn().mockImplementation(async (request) => ({
      ok: true,
      effect: "merge",
      idempotencyKey: request.idempotencyKey,
      state: "merged",
      mergeCommit: null,
    }));
    renderPanePane(detail, transport, mutationTransport(merge));
    const title = await screen.findByRole("link", { name: /Keep pull request state legible/ });

    vi.setSystemTime(loadedAt + SIX_MINUTES_MS);
    vi.mocked(transport.get).mockResolvedValue(unavailableRead);
    await act(async () => {
      await usePullRequestDetailStore.getState().refreshEntry(key, { force: true, transport });
    });

    expect(await screen.findByText("Couldn’t refresh · from 6m ago")).toBeVisible();
    expect(title).toBeVisible();
    expect(screen.queryByRole("button", { name: /merge/i })).not.toBeInTheDocument();

    const refreshed = createPullRequestDetail({ head: { ...detail.head, oid: NEW_HEAD }, mergeState: createPullRequestMergeState() });
    vi.mocked(transport.get).mockImplementation(async (request) => {
      if (request.resource === "detail") return createDetailGetResult(refreshed, loadedAt + SIX_MINUTES_MS);
      return { ok: true, resource: request.resource, items: [], nextCursor: null, ...pullRequestFreshness() } as PullRequestGetResult;
    });
    const strip = screen.getByText("Couldn’t refresh · from 6m ago").closest<HTMLElement>('[role="status"]')!;
    await user.click(within(strip).getByRole("button", { name: "Retry" }));

    await waitFor(() => expect(screen.queryByText(/Couldn’t refresh/)).not.toBeInTheDocument());
    expect(transport.getCapabilities).toHaveBeenCalledTimes(2);
    await user.click(await screen.findByRole("button", { name: "Squash and merge" }));
    expect(merge).not.toHaveBeenCalled();
    vi.setSystemTime(Date.now() + MERGE_DOUBLE_CLICK_MS + 1);
    await user.click(screen.getByRole("button", { name: "Confirm squash and merge" }));
    expect(merge).toHaveBeenCalledWith(expect.objectContaining({ expected: expect.objectContaining({ headOid: NEW_HEAD }) }));
  });

  it("docks the merge bar under every tab, and holds its split button while the view is stale", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const loadedAt = new Date("2026-07-11T12:00:00.000Z").getTime();
    vi.setSystemTime(loadedAt);
    const user = userEvent.setup();
    const detail = createPullRequestDetail({ mergeState: createPullRequestMergeState() });
    const key = getPullRequestDetailKey(detail.identity);
    const transport = readTransport(createDetailGetResult(detail, loadedAt));
    renderPanePane(detail, transport);

    const merge = await screen.findByRole("button", { name: "Squash and merge" });
    expect(merge).toBeEnabled();
    await user.click(screen.getByRole("tab", { name: /code/i }));
    expect(await screen.findByTestId("pull-request-code-panel")).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Merge" })).toBeInTheDocument();

    vi.setSystemTime(loadedAt + SIX_MINUTES_MS);
    vi.mocked(transport.get).mockResolvedValue(unavailableRead);
    await act(async () => {
      await usePullRequestDetailStore.getState().refreshEntry(key, { force: true, transport });
    });
    await screen.findByText("Couldn’t refresh · from 6m ago");
    expect(screen.getByRole("button", { name: "Squash and merge" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Merge options" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Squash and merge" })).toHaveAccessibleDescription(STALE_ACTION_REASON);
  });

  it.each([
    ["GitHub reports the branch is behind", { status: "behind" as const }],
    ["the base requires a merge queue", { queueRequired: true }],
  ])("keeps the header link to GitHub and offers no merge action when %s", async (_name, mergeState) => {
    const detail = createPullRequestDetail({
      mergeState: createPullRequestMergeState(mergeState),
      viewerCanBypassMergeRequirements: true,
    });
    renderPanePane(detail, readTransport(createDetailGetResult(detail)));

    const group = await screen.findByRole("group", { name: "Merge" });
    expect(within(group).queryByRole("button")).not.toBeInTheDocument();
    const toGitHub = screen.getByRole("link", { name: /open on GitHub/ });
    expect(toGitHub).toHaveAttribute("href", detail.url);
  });

  it("folds Summary except the Description and drops the tab row's check status for a merged pull request", async () => {
    const detail = createPullRequestDetail({
      state: "merged",
      mergedAt: "2026-07-11T11:54:00.000Z",
      closedAt: "2026-07-11T11:54:00.000Z",
      checks: createMockPullRequestChecks("failing"),
      checkCount: 4,
    });
    renderPanePane(detail, readTransport(createDetailGetResult(detail)));

    expect(await screen.findByRole("region", { name: "Description" })).toBeVisible();
    expect(screen.getByRole("button", { name: /^Checks, \d+ loaded of 4$/ })).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByRole("button", { name: /^Comments, \d+ loaded of \d+$/ })).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("button", { name: /go to checks/ })).not.toBeInTheDocument();
  });

  it("keeps Summary's Checks and Comments open for an open pull request", async () => {
    const detail = createPullRequestDetail({ checks: createMockPullRequestChecks("failing"), checkCount: 4 });
    renderPanePane(detail, readTransport(createDetailGetResult(detail)));

    expect(await screen.findByRole("button", { name: /^Checks, \d+ loaded of 4$/ })).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("button", { name: /^Comments, \d+ loaded of \d+$/ })).toHaveAttribute("aria-expanded", "true");
  });

  it("drops the tab row's check status for a closed pull request too", async () => {
    const detail = createPullRequestDetail({ state: "closed", closedAt: "2026-07-11T11:54:00.000Z", checks: createMockPullRequestChecks("failing"), checkCount: 4 });
    renderPanePane(detail, readTransport(createDetailGetResult(detail)));

    await screen.findByRole("tablist", { name: "Pull request detail views" });
    expect(screen.queryByRole("button", { name: /go to checks/ })).not.toBeInTheDocument();
  });

  it("opens Summary and reveals the Checks section when the check status is pressed from another view", async () => {
    const user = userEvent.setup();
    const scrollIntoView = vi.fn();
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollIntoView;
    try {
      const detail = createPullRequestDetail({ checks: createMockPullRequestChecks("passing"), checkCount: 4 });
      renderPanePane(detail, readTransport(createDetailGetResult(detail)));
      const checks = await screen.findByRole("button", { name: /^Checks, \d+ loaded of 4$/ });
      await user.click(checks);
      expect(checks).toHaveAttribute("aria-expanded", "false");
      await user.click(screen.getByRole("tab", { name: "timeline" }));
      expect(screen.getByRole("tab", { name: "timeline" })).toHaveAttribute("aria-selected", "true");

      await user.click(screen.getByRole("button", { name: "All 4 passed, go to checks" }));

      expect(screen.getByRole("tab", { name: "summary" })).toHaveAttribute("aria-selected", "true");
      expect(await screen.findByRole("button", { name: /^Checks, \d+ loaded of 4$/ })).toHaveAttribute("aria-expanded", "true");
      expect(scrollIntoView).toHaveBeenCalledWith({ block: "start" });
    } finally {
      Element.prototype.scrollIntoView = original;
    }
  });
});
