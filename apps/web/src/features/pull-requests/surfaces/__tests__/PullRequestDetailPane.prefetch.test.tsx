import type {
  PullRequestFile,
  PullRequestGetRequest,
  PullRequestIdentity,
  PullRequestTimelineRequest,
} from "@mcode/contracts/pull-requests";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mockTransport } from "@/__tests__/mocks/transport";
import { usePullRequestCodeStore } from "@/features/pull-requests/state/pullRequestCodeStore";
import { usePullRequestCommitsStore } from "@/features/pull-requests/state/pullRequestCommitsStore";
import {
  getPullRequestDetailKey,
  usePullRequestDetailStore,
} from "@/features/pull-requests/state/pullRequestDetailStore";
import { usePullRequestMutationStore } from "@/features/pull-requests/state/pullRequestMutationStore";
import { usePullRequestStore } from "@/features/pull-requests/state/pullRequestStore";
import { usePullRequestViewedStore } from "@/features/pull-requests/state/pullRequestViewedStore";
import type { PullRequestTransport } from "@/transport/pull-requests";
import {
  FIXTURE_IDENTITY,
  createDetailGetResult,
  createPullRequestDetail,
  pullRequestFreshness,
} from "../../__tests__/fixtures";

vi.mock("@/transport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/transport")>()),
  getTransport: () => mockTransport,
}));

vi.mock("../PullRequestDiffViewport", () => ({
  PullRequestDiffViewport: () => <div data-testid="code-viewport-seam" />,
}));

import { PullRequestDetailPane } from "../PullRequestDetailPane";

const BASE_OID = "b".repeat(40);
const HEAD_OID = "a".repeat(40);
const VIEWER = { providerNodeId: "viewer-node", login: "mcode-reviewer", avatarUrl: null, profileUrl: null };
const allowed = { allowed: true } as const;

function file(index: number): PullRequestFile {
  return {
    locator: `file_${index}`,
    path: `apps/web/src/file-${index}.ts`,
    previousPath: null,
    changeType: "modified",
    additions: 2,
    deletions: 1,
    changes: 3,
    blobOid: index.toString(16).padStart(40, "0"),
    patchStatus: "available",
  };
}

function detailFor(identity: PullRequestIdentity) {
  // A new identity object on every read, as a refresh hands over: equal in value, never the same reference.
  return createPullRequestDetail({ identity: { ...identity } });
}

function fakeTransport(): PullRequestTransport {
  return {
    getCapabilities: vi.fn().mockResolvedValue({
      ok: true,
      viewer: VIEWER,
      capabilities: {
        read: allowed,
        teamRequests: allowed,
        comment: allowed,
        review: allowed,
        readiness: allowed,
        close: allowed,
        merge: allowed,
        reviewWorktree: allowed,
        attachments: allowed,
      },
      ...pullRequestFreshness(),
    }),
    list: vi.fn().mockResolvedValue({ ok: false }),
    get: vi.fn().mockImplementation(async (request: PullRequestGetRequest) =>
      request.resource === "detail"
        ? createDetailGetResult(detailFor(request.identity))
        : { ok: true, resource: request.resource, items: [], nextCursor: null, ...pullRequestFreshness() },
    ),
    timeline: vi.fn().mockImplementation(async (request: PullRequestTimelineRequest) => ({
      ok: true,
      lane: request.lane,
      items: [],
      olderCursor: null,
      newerCursor: "timeline-end",
      hasMoreOlder: false,
      hasMoreNewer: false,
      ...pullRequestFreshness(),
    })),
    files: vi.fn().mockResolvedValue({
      ok: true,
      items: [file(1), file(2), file(3)],
      nextCursor: null,
      baseOid: BASE_OID,
      headOid: HEAD_OID,
      ...pullRequestFreshness(),
    }),
    patch: vi.fn().mockResolvedValue({ ok: false, error: { code: "remote_unavailable", message: "offline" } }),
    cancel: vi.fn().mockResolvedValue({ ok: true, cancelled: true }),
  };
}

/** Opens the pull request and lets its detail land first, so the pane paints ready on its first render. */
async function openLoaded(identity: PullRequestIdentity, transport: PullRequestTransport) {
  const key = getPullRequestDetailKey(identity);
  usePullRequestDetailStore.getState().open("screen", identity, transport);
  await usePullRequestDetailStore.getState().loadDetail(key, transport);
  return key;
}

function renderPane(identity: PullRequestIdentity, key: string, transport: PullRequestTransport) {
  return render(
    <PullRequestDetailPane
      identityKey={key}
      known={createPullRequestDetail({ identity })}
      isNarrow={false}
      onClose={vi.fn()}
      transport={transport}
    />,
  );
}

/** Runs the deferred start and everything it unlocks: each round resolves reads, which schedule the next one. */
async function settle(): Promise<void> {
  for (let round = 0; round < 6; round += 1) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
  }
}

function initialTimelineCalls(transport: PullRequestTransport): number {
  return vi.mocked(transport.timeline).mock.calls.filter(([request]) => request.lane === "initial").length;
}

function expectEachReadSentOnce(transport: PullRequestTransport): void {
  expect(transport.files).toHaveBeenCalledTimes(1);
  expect(mockTransport.getPullRequestViewedFiles).toHaveBeenCalledTimes(1);
  expect(initialTimelineCalls(transport)).toBe(1);
}

/** What a visit that stays on Summary sends: the pull request's own reads, plus the early Code and Timeline reads. */
const SUMMARY_ONLY_REQUESTS = {
  capabilities: 1,
  "get detail": 1,
  "get checks": 1,
  "get comments": 1,
  "timeline initial": 1,
  "timeline older or newer": 0,
  files: 1,
  patch: 1,
  "viewed files": 1,
  commits: 0,
  "since review": 0,
};

/**
 * Every request a Summary-only visit sends to the server, by what it asks for. Each of these reaches GitHub, and a
 * patch read is several GitHub requests on its own, so this is the number the viewer's rate limit pays for.
 */
function requestBudget(transport: PullRequestTransport): Record<string, number> {
  const count = (calls: readonly unknown[]) => calls.length;
  const getCalls = vi.mocked(transport.get).mock.calls.map(([request]) => request.resource);
  const timelineCalls = vi.mocked(transport.timeline).mock.calls.map(([request]) => request.lane);
  return {
    capabilities: count(vi.mocked(transport.getCapabilities).mock.calls),
    "get detail": getCalls.filter((resource) => resource === "detail").length,
    "get checks": getCalls.filter((resource) => resource === "checks").length,
    "get comments": getCalls.filter((resource) => resource === "comments").length,
    "timeline initial": timelineCalls.filter((lane) => lane === "initial").length,
    "timeline older or newer": timelineCalls.filter((lane) => lane !== "initial").length,
    files: count(vi.mocked(transport.files).mock.calls),
    patch: count(vi.mocked(transport.patch).mock.calls),
    "viewed files": count(vi.mocked(mockTransport.getPullRequestViewedFiles).mock.calls),
    commits: count(vi.mocked(mockTransport.getPullRequestCommits).mock.calls),
    "since review": count(vi.mocked(mockTransport.getPullRequestSinceReview).mock.calls),
  };
}

describe("PullRequestDetailPane tab prefetch", () => {
  beforeAll(async () => {
    // The pane loads Code as a separate chunk; having it in the module cache keeps the first tab switch off the clock.
    await import("../PullRequestCode");
  }, 30_000);

  beforeEach(() => {
    // The interval and the clock too: the poll is an interval, and a lane is stale when the clock passes its staleAt.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    usePullRequestDetailStore.setState({ entries: {}, surfaces: {} });
    usePullRequestMutationStore.setState({ lanes: {}, commentDrafts: {} });
    usePullRequestCodeStore.getState().reset();
    usePullRequestCommitsStore.getState().reset();
    usePullRequestViewedStore.getState().reset();
    usePullRequestStore.getState().reset();
    usePullRequestStore.setState({ viewer: { status: "ready", viewer: VIEWER } });
    vi.mocked(mockTransport.getPullRequestViewedFiles).mockClear();
    vi.mocked(mockTransport.getPullRequestViewedFiles).mockResolvedValue({
      ok: true,
      paths: [],
      nextCursor: null,
      headOid: HEAD_OID,
    });
    vi.mocked(mockTransport.getPullRequestCommits).mockClear();
  });

  afterEach(() => {
    cleanup();
    vi.mocked(document.hasFocus).mockRestore();
    vi.useRealTimers();
  });

  it("reads the file list, the Viewed marks and the first Timeline page while Summary stays open", async () => {
    const transport = fakeTransport();
    const key = await openLoaded(FIXTURE_IDENTITY, transport);
    renderPane(FIXTURE_IDENTITY, key, transport);
    await settle();

    expectEachReadSentOnce(transport);
    const filesRequest = vi.mocked(transport.files).mock.calls[0]?.[0];
    expect(filesRequest).toMatchObject({ baseOid: BASE_OID, headOid: HEAD_OID, identity: FIXTURE_IDENTITY });
    expect(filesRequest?.commitOid).toBeUndefined();
    expect(filesRequest?.range).toBeUndefined();
    expect(mockTransport.getPullRequestViewedFiles).toHaveBeenCalledWith(
      expect.objectContaining({ headOid: HEAD_OID, identity: FIXTURE_IDENTITY }),
    );
    // The open file's patch follows the file list on its own, so the first screen of Code has its diff too. The
    // folded files read theirs when the viewer opens them.
    expect(transport.patch).toHaveBeenCalledTimes(1);
    expect(vi.mocked(transport.patch).mock.calls[0]?.[0]).toMatchObject({ locator: "file_1" });
  });

  it("sends exactly the request budget for a pull request of three files opened and left on Summary", async () => {
    const transport = fakeTransport();
    vi.mocked(mockTransport.getPullRequestSinceReview).mockClear();
    const key = await openLoaded(FIXTURE_IDENTITY, transport);
    renderPane(FIXTURE_IDENTITY, key, transport);
    await settle();

    // One patch, for the one file Code opens. A patch read is three GitHub requests on the server, and the two folded
    // files read theirs only when opened, so a visit that never leaves Summary spends nothing on them.
    expect(requestBudget(transport)).toEqual(SUMMARY_ONLY_REQUESTS);
  });

  it("reads the first Timeline page while the GitHub viewer is still loading, and the Code reads once it arrives", async () => {
    const transport = fakeTransport();
    const key = await openLoaded(FIXTURE_IDENTITY, transport);
    // The viewer lookup has not answered, and Timeline needs no viewer to be read.
    let answerViewer: (value: Awaited<ReturnType<PullRequestTransport["getCapabilities"]>>) => void = () => {};
    const capabilities = vi.mocked(transport.getCapabilities);
    const answered = await capabilities({ operationId: "capabilities-probe", provider: "github" });
    capabilities.mockClear();
    capabilities.mockReturnValueOnce(new Promise((resolve) => (answerViewer = resolve)));
    usePullRequestStore.setState({ viewer: { status: "loading" } });
    renderPane(FIXTURE_IDENTITY, key, transport);
    await settle();

    expect(initialTimelineCalls(transport)).toBe(1);
    expect(transport.files).not.toHaveBeenCalled();

    await act(async () => answerViewer(answered));
    await settle();

    expect(transport.files).toHaveBeenCalledTimes(1);
    expect(initialTimelineCalls(transport)).toBe(1);
  });

  it("sends no second request when the Code and Timeline tabs open afterwards", async () => {
    const transport = fakeTransport();
    const key = await openLoaded(FIXTURE_IDENTITY, transport);
    const view = renderPane(FIXTURE_IDENTITY, key, transport);
    await settle();
    expectEachReadSentOnce(transport);

    fireEvent.click(view.getByRole("tab", { name: "code" }));
    await settle();
    // The viewport is Code's own file list on screen, so Code has mounted and run its effects.
    expect(view.getByTestId("code-viewport-seam")).toBeInTheDocument();
    expect(mockTransport.getPullRequestCommits).toHaveBeenCalled();
    fireEvent.click(view.getByRole("tab", { name: "timeline" }));
    await settle();

    expectEachReadSentOnce(transport);
  });

  it("sends nothing for a pull request left before the deferred start", async () => {
    const transport = fakeTransport();
    const left = await openLoaded(FIXTURE_IDENTITY, transport);
    renderPane(FIXTURE_IDENTITY, left, transport).unmount();
    await settle();
    expect(transport.files).not.toHaveBeenCalled();
    expect(initialTimelineCalls(transport)).toBe(0);

    // The same pane, kept open, does start: the silence above is the pane having left, not a pane that never starts.
    const opened = { ...FIXTURE_IDENTITY, number: FIXTURE_IDENTITY.number + 1 };
    const key = await openLoaded(opened, transport);
    renderPane(opened, key, transport);
    await settle();

    expect(vi.mocked(transport.files).mock.calls.map(([request]) => request.identity.number)).toEqual([opened.number]);
    expect(vi.mocked(transport.timeline).mock.calls.map(([request]) => request.identity.number)).toEqual([
      opened.number,
    ]);
  });

  it("does not read again when a refresh hands the pane an equal identity", async () => {
    const transport = fakeTransport();
    const key = await openLoaded(FIXTURE_IDENTITY, transport);
    renderPane(FIXTURE_IDENTITY, key, transport);
    await settle();
    expectEachReadSentOnce(transport);

    await act(async () => {
      await usePullRequestDetailStore.getState().refreshEntry(key, { force: true, transport });
    });
    await settle();

    expectEachReadSentOnce(transport);
  });

  describe("the 30 s poll and the prefetched Timeline", () => {
    const POLL_MS = 30_000;

    async function advancePolls(count: number): Promise<void> {
      for (let poll = 0; poll < count; poll += 1) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(POLL_MS);
        });
      }
    }

    function timelineCalls(transport: PullRequestTransport): number {
      return vi.mocked(transport.timeline).mock.calls.length;
    }

    function detailCalls(transport: PullRequestTransport): number {
      return vi.mocked(transport.get).mock.calls.filter(([request]) => request.resource === "detail").length;
    }

    async function openOnSummary(transport: PullRequestTransport) {
      const key = await openLoaded(FIXTURE_IDENTITY, transport);
      const view = renderPane(FIXTURE_IDENTITY, key, transport);
      await settle();
      // The first Timeline page came with the prefetch, so the page is read and nobody has opened its tab.
      expect(timelineCalls(transport)).toBe(1);
      return view;
    }

    it("sends no Timeline request while Summary is open, however many polls pass", async () => {
      const transport = fakeTransport();
      await openOnSummary(transport);
      const detailBefore = detailCalls(transport);

      await advancePolls(4);

      // The polls ran, so the silence is the Timeline being left alone and not a dead poll.
      expect(detailCalls(transport)).toBeGreaterThan(detailBefore);
      expect(timelineCalls(transport)).toBe(1);
    });

    it("refreshes the Timeline on each poll while its tab is showing, and stops when the tab is left", async () => {
      const transport = fakeTransport();
      const view = await openOnSummary(transport);
      fireEvent.click(view.getByRole("tab", { name: "timeline" }));
      await settle();
      const shown = timelineCalls(transport);

      await advancePolls(2);
      expect(timelineCalls(transport)).toBe(shown + 2);

      fireEvent.click(view.getByRole("tab", { name: "summary" }));
      await settle();
      const left = timelineCalls(transport);
      await advancePolls(3);
      expect(timelineCalls(transport)).toBe(left);
    });

    it("sends no catch-up read when its tab opens on a first page read seconds ago", async () => {
      const transport = fakeTransport();
      const view = await openOnSummary(transport);

      fireEvent.click(view.getByRole("tab", { name: "timeline" }));
      await settle();

      expect(vi.mocked(transport.timeline).mock.calls.map(([request]) => request.lane)).toEqual(["initial"]);
    });

    it("catches the Timeline up once when its tab opens on a first page older than the poll interval", async () => {
      const transport = fakeTransport();
      const view = await openOnSummary(transport);
      await advancePolls(3);
      expect(timelineCalls(transport)).toBe(1);

      fireEvent.click(view.getByRole("tab", { name: "timeline" }));
      await settle();

      const requests = vi.mocked(transport.timeline).mock.calls.map(([request]) => request);
      expect(requests.map((request) => request.lane)).toEqual(["initial", "newer"]);
      expect(requests[1]?.cursor).toBe("timeline-end");
    });
  });

  it("leaves the file list to the Code tab when a commit comparison is picked", async () => {
    const transport = fakeTransport();
    const key = await openLoaded(FIXTURE_IDENTITY, transport);
    usePullRequestCommitsStore.getState().select(key, "c".repeat(40));
    renderPane(FIXTURE_IDENTITY, key, transport);
    await settle();

    // Code waits for the picked commit's parent before it reads files, so the All commits list is not its first read.
    expect(initialTimelineCalls(transport)).toBe(1);
    expect(mockTransport.getPullRequestViewedFiles).toHaveBeenCalledTimes(1);
    expect(transport.files).not.toHaveBeenCalled();
  });
});
