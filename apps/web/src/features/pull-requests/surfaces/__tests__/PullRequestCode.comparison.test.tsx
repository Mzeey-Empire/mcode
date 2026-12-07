import type {
  PullRequestCommit,
  PullRequestCommitsResult,
  PullRequestFile,
  PullRequestFilesResult,
  PullRequestGetResult,
  PullRequestReviewThread,
  PullRequestViewedFilesResult,
} from "@mcode/contracts/pull-requests";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockTransport } from "@/__tests__/mocks/transport";
import { usePullRequestCodeStore } from "@/features/pull-requests/state/pullRequestCodeStore";
import { getPullRequestDetailKey, usePullRequestDetailStore } from "@/features/pull-requests/state/pullRequestDetailStore";
import { usePullRequestStore } from "@/features/pull-requests/state/pullRequestStore";
import type { PullRequestTransport } from "@/transport/pull-requests";
import {
  createCommitsResult,
  createPullRequestCommit,
  createPullRequestDetail,
  FIXTURE_IDENTITY,
  fixtureOid,
} from "../../__tests__/fixtures";
import { usePullRequestCodeRevealStore } from "../../state/pullRequestCodeRevealStore";
import { pullRequestCommitsScopeKey, usePullRequestCommitsStore } from "../../state/pullRequestCommitsStore";
import { usePullRequestFileTreeStore } from "../../state/pullRequestFileTreeStore";
import {
  PULL_REQUEST_FILE_TREE_DEFAULT_WIDTHS,
  usePullRequestFileTreeWidthStore,
} from "../../state/pullRequestFileTreeWidthStore";
import { usePullRequestViewedStore } from "../../state/pullRequestViewedStore";
import type { PullRequestDetailPlacement } from "../PullRequestDetailToolbar";
import type { PullRequestDiffTarget } from "../PullRequestDiffViewport";

vi.mock("@/transport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/transport")>()),
  getTransport: () => mockTransport,
}));

const seam = vi.hoisted(() => ({ targets: [] as Array<{ nonce: number; path: string; threadId?: string }> }));

vi.mock("../PullRequestDiffViewport", async () => {
  const { useEffect } = await import("react");
  return {
    PullRequestDiffViewport: ({
      files,
      commitOid,
      sinceReview,
      reviewThreads,
      target,
      onTargetSettled,
    }: {
      files: PullRequestFile[];
      commitOid: string | null;
      sinceReview?: boolean;
      reviewThreads: PullRequestReviewThread[];
      target: PullRequestDiffTarget | null;
      onTargetSettled: (nonce: number) => void;
    }) => {
      // The real viewport scrolls to the target and then reports it placed.
      useEffect(() => {
        if (!target) return;
        seam.targets.push(target);
        onTargetSettled(target.nonce);
      }, [onTargetSettled, target]);
      return (
        <div
          data-testid="diff-seam"
          data-commit={commitOid ?? "all"}
          data-since={sinceReview ? "yes" : "no"}
          data-paths={files.map((file) => file.path).join("|")}
          data-threads={reviewThreads.length}
        />
      );
    },
  };
});

import { PullRequestCode } from "../PullRequestCode";

const BASE_OID = "a".repeat(40);
const HEAD_OID = "b".repeat(40);
const IDENTITY_KEY = getPullRequestDetailKey(FIXTURE_IDENTITY);
const FRESHNESS = {
  snapshotVersion: "snapshot-1",
  fetchedAt: "2026-07-11T12:00:00.000Z",
  staleAt: "2026-07-11T12:00:30.000Z",
  boundedData: null,
} as const;
const DETAIL = createPullRequestDetail({
  base: { owner: "o", repository: "r", name: "main", oid: BASE_OID },
  head: { owner: "o", repository: "r", name: "feature", oid: HEAD_OID },
  changedFiles: 3,
});

function file(path: string): PullRequestFile {
  return {
    locator: `loc_${path}`,
    path,
    previousPath: null,
    changeType: "modified",
    additions: 2,
    deletions: 1,
    changes: 3,
    blobOid: "c".repeat(40),
    patchStatus: "available",
  };
}

const ALL_FILES = [file("apps/web/src/store.ts"), file("apps/web/src/view.ts"), file("docs/guide.md")];
const FILES_BY_COMMIT: Record<string, PullRequestFile[]> = {
  [fixtureOid(1)]: [file("apps/web/src/store.ts")],
  [fixtureOid(2)]: [file("docs/guide.md"), file("apps/web/src/view.ts")],
};
const COMMITS: PullRequestCommit[] = [
  createPullRequestCommit(2, { subject: "Document the view" }),
  createPullRequestCommit(1, { subject: "Add the store" }),
];

function filesResult(items: PullRequestFile[], request: { baseOid: string; headOid: string }): PullRequestFilesResult {
  return { ok: true, items, nextCursor: null, baseOid: request.baseOid, headOid: request.headOid, ...FRESHNESS };
}

function thread(index: number, path: string): PullRequestReviewThread {
  return {
    kind: "review_thread",
    providerNodeId: `THREAD_${index}`,
    path,
    line: index,
    startLine: null,
    side: "right",
    startSide: null,
    originalLine: index,
    originalStartLine: null,
    subjectType: "line",
    commitOid: HEAD_OID,
    headOid: HEAD_OID,
    isResolved: false,
    isOutdated: false,
    createdAt: "2026-07-11T12:00:00.000Z",
    updatedAt: "2026-07-11T12:00:00.000Z",
    totalCount: 0,
    comments: [],
  };
}

interface Served {
  threads: PullRequestReviewThread[];
  viewed: string[];
  filesFor: (commitOid: string | undefined) => Promise<PullRequestFile[]> | PullRequestFile[];
  /** The net files between the reviewed commit and the head, as GitHub's comparison lists them. */
  rangeFilesFor: (baseOid: string) => Promise<PullRequestFile[]> | PullRequestFile[];
  /** What GitHub reports for the viewer's last review of this head. */
  baseline: { oid: string; commitCount: number; changedFiles: number } | null;
}

function serve(overrides: Partial<Served> = {}) {
  const served: Served = {
    threads: [thread(1, ALL_FILES[0].path)],
    viewed: [],
    filesFor: (commitOid) => (commitOid ? (FILES_BY_COMMIT[commitOid] ?? []) : ALL_FILES),
    rangeFilesFor: () => [],
    baseline: null,
    ...overrides,
  };
  vi.mocked(mockTransport.getPullRequestSinceReview).mockImplementation(async (request) => ({
    ok: true,
    headOid: request.headOid,
    baseline: served.baseline,
  }));
  vi.mocked(mockTransport.getPullRequestCommits).mockResolvedValue(
    createCommitsResult(COMMITS, null, HEAD_OID) as PullRequestCommitsResult,
  );
  vi.mocked(mockTransport.getPullRequestViewedFiles).mockResolvedValue({
    ok: true,
    paths: served.viewed,
    nextCursor: null,
    headOid: HEAD_OID,
  } satisfies PullRequestViewedFilesResult);
  const files = vi.fn(async (request: { baseOid: string; headOid: string; commitOid?: string; range?: true }) =>
    filesResult(
      await (request.range ? served.rangeFilesFor(request.baseOid) : served.filesFor(request.commitOid)),
      request,
    ),
  );
  const patch = vi.fn().mockResolvedValue({ ok: false });
  const transport: PullRequestTransport = {
    getCapabilities: vi.fn().mockResolvedValue({ ok: false }),
    list: vi.fn().mockResolvedValue({ ok: false }),
    get: vi.fn().mockResolvedValue({
      ok: true,
      resource: "comments",
      items: served.threads,
      nextCursor: null,
      ...FRESHNESS,
    } satisfies PullRequestGetResult),
    timeline: vi.fn().mockResolvedValue({ ok: false }),
    files,
    patch,
    cancel: vi.fn().mockResolvedValue({ ok: true, cancelled: true }),
  };
  return { transport, files, patch };
}

function renderCode(transport: PullRequestTransport, placement: PullRequestDetailPlacement = "screen") {
  usePullRequestDetailStore.getState().open("screen", FIXTURE_IDENTITY, transport);
  return render(
    <PullRequestCode
      identity={FIXTURE_IDENTITY}
      identityKey={IDENTITY_KEY}
      baseOid={BASE_OID}
      headOid={HEAD_OID}
      isNarrow={false}
      transport={transport}
      detail={DETAIL}
      placement={placement}
    />,
  );
}

async function pickCommit(subject: string): Promise<void> {
  await userEvent.click(screen.getByRole("button", { name: /^Comparison:/ }));
  await userEvent.type(await screen.findByRole("combobox"), subject);
  await userEvent.click(await screen.findByRole("option", { name: new RegExp(subject) }));
}

async function pickAllCommits(): Promise<void> {
  await userEvent.click(screen.getByRole("button", { name: /^Comparison:/ }));
  await userEvent.click(await screen.findByRole("option", { name: /All commits/ }));
}

async function pickSinceReview(): Promise<void> {
  await userEvent.click(screen.getByRole("button", { name: /^Comparison:/ }));
  await userEvent.click(await screen.findByRole("option", { name: /Since your last review/ }));
}

function seamPaths(): string[] {
  const paths = screen.getByTestId("diff-seam").getAttribute("data-paths") ?? "";
  return paths === "" ? [] : paths.split("|");
}

describe("PullRequestCode comparison, tree and reveal", () => {
  beforeEach(() => {
    seam.targets = [];
    usePullRequestCodeStore.setState({ entries: {}, patches: {}, activeSnapshotKey: null });
    usePullRequestDetailStore.setState({ entries: {}, surfaces: {} });
    usePullRequestCommitsStore.getState().reset();
    usePullRequestViewedStore.getState().reset();
    usePullRequestFileTreeStore.getState().reset();
    usePullRequestFileTreeWidthStore.setState({ widths: { ...PULL_REQUEST_FILE_TREE_DEFAULT_WIDTHS } });
    usePullRequestCodeRevealStore.getState().reset();
    usePullRequestStore.setState({
      viewer: {
        status: "ready",
        viewer: { providerNodeId: "VIEWER_1", login: "reviewer", avatarUrl: null, profileUrl: null },
      },
    });
  });

  describe("viewed marks reads", () => {
    it("reads them once, and not again when a refresh hands Code an equal pull request identity", async () => {
      const { transport } = serve();
      const view = renderCode(transport);
      await waitFor(() => expect(seamPaths()).toHaveLength(3));
      expect(mockTransport.getPullRequestViewedFiles).toHaveBeenCalledTimes(1);

      view.rerender(
        <PullRequestCode
          identity={{ ...FIXTURE_IDENTITY }}
          identityKey={IDENTITY_KEY}
          baseOid={BASE_OID}
          headOid={HEAD_OID}
          isNarrow={false}
          transport={transport}
          detail={DETAIL}
          placement="screen"
        />,
      );
      await act(async () => {});

      expect(mockTransport.getPullRequestViewedFiles).toHaveBeenCalledTimes(1);
    });
  });

  describe("commit comparison", () => {
    it("shows each commit's own files, then the full diff again on All commits", async () => {
      const { transport, files } = serve();
      renderCode(transport);
      await waitFor(() => expect(seamPaths()).toEqual(ALL_FILES.map((item) => item.path)));
      expect(screen.getByTestId("diff-seam")).toHaveAttribute("data-commit", "all");

      await pickCommit("Add the store");
      await waitFor(() => expect(screen.getByTestId("diff-seam")).toHaveAttribute("data-commit", fixtureOid(1)));
      await waitFor(() => expect(seamPaths()).toEqual(["apps/web/src/store.ts"]));
      expect(files).toHaveBeenCalledWith(
        expect.objectContaining({ commitOid: fixtureOid(1), headOid: fixtureOid(1), baseOid: fixtureOid(0) }),
      );

      await pickAllCommits();
      await waitFor(() => expect(screen.getByTestId("diff-seam")).toHaveAttribute("data-commit", "all"));
      await waitFor(() => expect(seamPaths()).toEqual(ALL_FILES.map((item) => item.path)));
    });

    it("gives two commits only the files each one touched", async () => {
      const { transport } = serve();
      renderCode(transport);
      await waitFor(() => expect(seamPaths()).toHaveLength(3));

      await pickCommit("Document the view");
      await waitFor(() => expect(seamPaths()).toEqual(["docs/guide.md", "apps/web/src/view.ts"]));
      await pickCommit("Add the store");
      await waitFor(() => expect(seamPaths()).toEqual(["apps/web/src/store.ts"]));
    });

    it("never paints a slow response for a commit that was left before it arrived", async () => {
      let releaseSlow: (items: PullRequestFile[]) => void = () => undefined;
      const slow = new Promise<PullRequestFile[]>((resolve) => (releaseSlow = resolve));
      const { transport } = serve({
        filesFor: (commitOid) => {
          if (commitOid === fixtureOid(1)) return slow;
          return commitOid ? (FILES_BY_COMMIT[commitOid] ?? []) : ALL_FILES;
        },
      });
      renderCode(transport);
      await waitFor(() => expect(seamPaths()).toHaveLength(3));

      await pickCommit("Add the store");
      await pickCommit("Document the view");
      await waitFor(() => expect(seamPaths()).toEqual(["docs/guide.md", "apps/web/src/view.ts"]));

      await act(async () => {
        releaseSlow([file("late/should-not-paint.ts")]);
        await slow;
      });
      expect(seamPaths()).toEqual(["docs/guide.md", "apps/web/src/view.ts"]);
      expect(screen.getByTestId("diff-seam")).toHaveAttribute("data-commit", fixtureOid(2));
    });

    it("drops the threads from a commit's own diff and restores them on All commits", async () => {
      const { transport } = serve();
      renderCode(transport);
      await waitFor(() => expect(screen.getByTestId("diff-seam")).toHaveAttribute("data-threads", "1"));
      await pickCommit("Add the store");
      await waitFor(() => expect(seamPaths()).toEqual(["apps/web/src/store.ts"]));
      await pickAllCommits();
      await waitFor(() => expect(seamPaths()).toHaveLength(3));
      expect(screen.getByTestId("diff-seam")).toHaveAttribute("data-threads", "1");
    });

    it("counts a picked commit's files and lines in the pinned bar, and none on All commits", async () => {
      const { transport } = serve();
      renderCode(transport);
      await waitFor(() => expect(seamPaths()).toHaveLength(3));
      expect(screen.queryByTestId("pull-request-code-commit-stat")).not.toBeInTheDocument();

      await pickCommit("Add the store");
      expect(await screen.findByTestId("pull-request-code-commit-stat")).toHaveTextContent("2 files");
    });

    describe("when the picked commit cannot be resolved", () => {
      const PICKED = fixtureOid(1);
      const pickBeforeOpening = () =>
        usePullRequestCommitsStore.setState({ selected: { [IDENTITY_KEY]: { kind: "commit", oid: PICKED } } });

      it("says the commit list failed and Retry finishes the comparison, instead of waiting forever", async () => {
        const { transport } = serve();
        vi.mocked(mockTransport.getPullRequestCommits)
          .mockResolvedValueOnce({ ok: false, error: { code: "remote_unavailable", message: "GitHub is unreachable." } })
          .mockResolvedValue(createCommitsResult(COMMITS, null, HEAD_OID) as PullRequestCommitsResult);
        pickBeforeOpening();
        renderCode(transport);

        expect(await screen.findByRole("alert")).toHaveTextContent("GitHub is unreachable.");
        expect(screen.queryByText("Loading changed files")).not.toBeInTheDocument();
        expect(usePullRequestCommitsStore.getState().selected[IDENTITY_KEY]).toEqual({ kind: "commit", oid: PICKED });

        await userEvent.click(screen.getByRole("button", { name: "Retry" }));

        await waitFor(() => expect(screen.getByTestId("diff-seam")).toHaveAttribute("data-commit", PICKED));
        await waitFor(() => expect(seamPaths()).toEqual(["apps/web/src/store.ts"]));
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      });

      it("says the commit is no longer in the pull request, keeps showing All commits, and Dismiss clears the pick", async () => {
        const { transport } = serve();
        vi.mocked(mockTransport.getPullRequestCommits).mockResolvedValue(
          createCommitsResult([createPullRequestCommit(2, { subject: "Document the view" })], null, HEAD_OID) as PullRequestCommitsResult,
        );
        pickBeforeOpening();
        renderCode(transport);

        expect(await screen.findByText(`Commit ${PICKED.slice(0, 7)} is no longer in this pull request. Showing all commits.`)).toBeVisible();
        await waitFor(() => expect(seamPaths()).toEqual(ALL_FILES.map((item) => item.path)));
        expect(screen.getByTestId("diff-seam")).toHaveAttribute("data-commit", "all");

        await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));

        expect(screen.queryByText(/is no longer in this pull request/)).not.toBeInTheDocument();
        expect(usePullRequestCommitsStore.getState().selected[IDENTITY_KEY]).toBeUndefined();
      });
    });
  });

  describe("a picked commit beyond the first commit page", () => {
    const PICKED = fixtureOid(1);
    const pickBeforeOpening = () =>
      usePullRequestCommitsStore.setState({ selected: { [IDENTITY_KEY]: { kind: "commit", oid: PICKED } } });
    const commitCalls = () => vi.mocked(mockTransport.getPullRequestCommits).mock.calls.length;

    beforeEach(() => {
      vi.mocked(mockTransport.getPullRequestCommits).mockClear();
    });

    it("reads further pages by itself, with no diff on screen meanwhile, until the commit resolves", async () => {
      const { transport } = serve();
      let releasePageTwo: (commits: PullRequestCommit[]) => void = () => undefined;
      const pageTwo = new Promise<PullRequestCommit[]>((resolve) => (releasePageTwo = resolve));
      vi.mocked(mockTransport.getPullRequestCommits).mockImplementation(async (request) =>
        request.cursor
          ? (createCommitsResult(await pageTwo, null, HEAD_OID) as PullRequestCommitsResult)
          : (createCommitsResult([createPullRequestCommit(10), createPullRequestCommit(9)], "page-2", HEAD_OID) as PullRequestCommitsResult),
      );
      pickBeforeOpening();
      renderCode(transport);

      expect(await screen.findByText("Loading the picked commit")).toBeVisible();
      await waitFor(() => expect(commitCalls()).toBe(2));
      expect(screen.queryByTestId("diff-seam")).not.toBeInTheDocument();

      await act(async () => releasePageTwo([createPullRequestCommit(1, { subject: "Add the store" })]));

      await waitFor(() => expect(screen.getByTestId("diff-seam")).toHaveAttribute("data-commit", PICKED));
      await waitFor(() => expect(seamPaths()).toEqual(["apps/web/src/store.ts"]));
      expect(screen.queryByText("Loading the picked commit")).not.toBeInTheDocument();
    });

    it("says the commit was not found among the loaded commits, not that it is older or gone, when the bound is reached before it, and returns to All commits", async () => {
      const { transport } = serve();
      // Pages of 100 newest first, each with an older page behind it: the third page fills the bound of 300.
      vi.mocked(mockTransport.getPullRequestCommits).mockImplementation(async (request) => {
        const page = request.cursor ? Number(request.cursor) : 1;
        const items = Array.from({ length: 100 }, (_, index) => createPullRequestCommit(1000 + page * 100 - index));
        return createCommitsResult(items, String(page + 1), HEAD_OID) as PullRequestCommitsResult;
      });
      pickBeforeOpening();
      renderCode(transport);

      expect(
        await screen.findByText(
          `Commit ${PICKED.slice(0, 7)} was not found among the 300 loaded commits, so it cannot be opened. Showing all commits.`,
        ),
      ).toBeVisible();
      expect(screen.queryByText(/is no longer in this pull request/)).not.toBeInTheDocument();
      expect(commitCalls()).toBe(3);
      await waitFor(() => expect(seamPaths()).toEqual(ALL_FILES.map((item) => item.path)));

      await userEvent.click(screen.getByRole("button", { name: "Show all commits" }));

      expect(screen.queryByText(/not found among the 300 loaded commits/)).not.toBeInTheDocument();
      expect(usePullRequestCommitsStore.getState().selected[IDENTITY_KEY]).toBeUndefined();
    });

    it("shows the commit list's error with Retry, not a missing commit, when GitHub repeats a cursor, and Retry finishes the pick", async () => {
      const { transport } = serve();
      let reads = 0;
      vi.mocked(mockTransport.getPullRequestCommits).mockImplementation(async () => {
        reads += 1;
        if (reads === 1) return createCommitsResult([createPullRequestCommit(10)], "page-2", HEAD_OID) as PullRequestCommitsResult;
        if (reads === 2) return createCommitsResult([createPullRequestCommit(9)], "page-2", HEAD_OID) as PullRequestCommitsResult;
        return createCommitsResult([createPullRequestCommit(1, { subject: "Add the store" })], null, HEAD_OID) as PullRequestCommitsResult;
      });
      pickBeforeOpening();
      renderCode(transport);

      expect(await screen.findByText("Could not load the picked commit")).toBeVisible();
      expect(screen.queryByText(/is no longer in this pull request/)).not.toBeInTheDocument();
      expect(usePullRequestCommitsStore.getState().selected[IDENTITY_KEY]).toEqual({ kind: "commit", oid: PICKED });
      expect(commitCalls()).toBe(2);

      await userEvent.click(screen.getByRole("button", { name: "Retry" }));

      await waitFor(() => expect(screen.getByTestId("diff-seam")).toHaveAttribute("data-commit", PICKED));
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });

    it("reads the first commit page once, and not another page on each visit to Code", async () => {
      const { transport } = serve();
      vi.mocked(mockTransport.getPullRequestCommits).mockClear();
      vi.mocked(mockTransport.getPullRequestCommits).mockResolvedValue(
        createCommitsResult(COMMITS, "page-2", HEAD_OID) as PullRequestCommitsResult,
      );
      const first = renderCode(transport);
      await waitFor(() => expect(seamPaths()).toHaveLength(3));
      expect(commitCalls()).toBe(1);

      first.unmount();
      renderCode(transport);
      await waitFor(() => expect(seamPaths()).toHaveLength(3));

      expect(commitCalls()).toBe(1);
    });
  });

  describe("a comparison saved for this pull request while another pull request's answers are in the store", () => {
    const OTHER_IDENTITY = { ...FIXTURE_IDENTITY, number: FIXTURE_IDENTITY.number + 1 };
    const leaveAnswersOfAnotherPullRequest = (answers: Partial<ReturnType<typeof usePullRequestCommitsStore.getState>>) =>
      usePullRequestCommitsStore.setState({
        scope: {
          key: pullRequestCommitsScopeKey({ viewerNodeId: "VIEWER_1", identity: OTHER_IDENTITY, headOid: HEAD_OID }),
          identity: OTHER_IDENTITY,
          headOid: HEAD_OID,
        },
        ...answers,
      });

    it("keeps Since your last review when the other pull request's answer was that there is nothing to review", async () => {
      const baseline = { oid: "9".repeat(40), commitCount: 3, changedFiles: 1 };
      const { transport } = serve({ baseline, rangeFilesFor: () => [file("apps/web/src/view.ts")] });
      leaveAnswersOfAnotherPullRequest({
        selected: { [IDENTITY_KEY]: { kind: "since_review" } },
        sinceReview: { status: "none" },
        complete: true,
      });
      renderCode(transport);

      await waitFor(() => expect(screen.getByTestId("diff-seam")).toHaveAttribute("data-since", "yes"));
      expect(usePullRequestCommitsStore.getState().selected[IDENTITY_KEY]).toEqual({ kind: "since_review" });
    });

  });

  describe("Since your last review", () => {
    const BASELINE = { oid: "9".repeat(40), commitCount: 3, changedFiles: 1 };
    const NET_FILES = [file("apps/web/src/view.ts")];

    it("shows the net files from the reviewed commit to the head, counts its commits, and returns to All commits", async () => {
      const { transport, files } = serve({ baseline: BASELINE, rangeFilesFor: () => NET_FILES });
      renderCode(transport);
      await waitFor(() => expect(seamPaths()).toHaveLength(3));
      expect(screen.queryByTestId("pull-request-code-commit-stat")).not.toBeInTheDocument();

      await pickSinceReview();
      await waitFor(() => expect(screen.getByTestId("diff-seam")).toHaveAttribute("data-since", "yes"));
      await waitFor(() => expect(seamPaths()).toEqual(["apps/web/src/view.ts"]));
      expect(files).toHaveBeenCalledWith(
        expect.objectContaining({ range: true, baseOid: BASELINE.oid, headOid: HEAD_OID }),
      );
      expect(files).not.toHaveBeenCalledWith(expect.objectContaining({ range: true, commitOid: expect.anything() }));
      expect(screen.getByTestId("pull-request-code-commit-stat")).toHaveTextContent("3 commits");
      expect(screen.getByText("0 of 1 viewed")).toBeVisible();

      await pickAllCommits();
      await waitFor(() => expect(screen.getByTestId("diff-seam")).toHaveAttribute("data-since", "no"));
      await waitFor(() => expect(seamPaths()).toEqual(ALL_FILES.map((item) => item.path)));
      expect(screen.getByTestId("diff-seam")).toHaveAttribute("data-threads", "1");
    });

    it("shows no file when a later commit reverted the only edit since the review", async () => {
      const { transport } = serve({ baseline: { ...BASELINE, changedFiles: 0 }, rangeFilesFor: () => [] });
      renderCode(transport);
      await waitFor(() => expect(seamPaths()).toHaveLength(3));

      await pickSinceReview();

      expect(await screen.findByText("No changed files match this view.")).toBeVisible();
      expect(screen.queryByTestId("diff-seam")).not.toBeInTheDocument();
      expect(screen.getByTestId("pull-request-code-commit-stat")).toHaveTextContent("3 commits");
    });

    it("never paints a slow range that was left before it arrived", async () => {
      let releaseSlow: (items: PullRequestFile[]) => void = () => undefined;
      const slow = new Promise<PullRequestFile[]>((resolve) => (releaseSlow = resolve));
      const { transport } = serve({ baseline: BASELINE, rangeFilesFor: () => slow });
      renderCode(transport);
      await waitFor(() => expect(seamPaths()).toHaveLength(3));

      await pickSinceReview();
      await pickAllCommits();
      await waitFor(() => expect(screen.getByTestId("diff-seam")).toHaveAttribute("data-since", "no"));
      await act(async () => {
        releaseSlow([file("late/should-not-paint.ts")]);
        await slow;
      });

      expect(seamPaths()).toEqual(ALL_FILES.map((item) => item.path));
    });

    it("falls back to All commits when a force-push removed the reviewed commit", async () => {
      const { transport } = serve({ baseline: BASELINE, rangeFilesFor: () => NET_FILES });
      const { rerender } = renderCode(transport);
      await waitFor(() => expect(seamPaths()).toHaveLength(3));
      await pickSinceReview();
      await waitFor(() => expect(seamPaths()).toEqual(["apps/web/src/view.ts"]));

      // The new head no longer descends from the reviewed commit, so GitHub offers no baseline.
      vi.mocked(mockTransport.getPullRequestSinceReview).mockImplementation(async (request) => ({
        ok: true,
        headOid: request.headOid,
        baseline: null,
      }));
      rerender(
        <PullRequestCode
          identity={FIXTURE_IDENTITY}
          identityKey={IDENTITY_KEY}
          baseOid={BASE_OID}
          headOid={"d".repeat(40)}
          isNarrow={false}
          transport={transport}
          detail={DETAIL}
        />,
      );

      await waitFor(() => expect(screen.getByTestId("diff-seam")).toHaveAttribute("data-since", "no"));
      await waitFor(() => expect(seamPaths()).toEqual(ALL_FILES.map((item) => item.path)));
      expect(usePullRequestCommitsStore.getState().selected[IDENTITY_KEY]).toBeUndefined();
      await userEvent.click(screen.getByRole("button", { name: /^Comparison:/ }));
      await screen.findAllByRole("option");
      expect(screen.queryByRole("option", { name: /Since your last review/ })).not.toBeInTheDocument();
    });

    describe("when GitHub's review baseline cannot be read", () => {
      const pickBeforeOpening = () =>
        usePullRequestCommitsStore.setState({ selected: { [IDENTITY_KEY]: { kind: "since_review" } } });

      it("keeps the pick, says why, and Retry finishes it, instead of switching to All commits", async () => {
        const { transport } = serve({ baseline: BASELINE, rangeFilesFor: () => NET_FILES });
        vi.mocked(mockTransport.getPullRequestSinceReview)
          .mockResolvedValueOnce({ ok: false, error: { code: "remote_unavailable", message: "Review lookup failed." } })
          .mockImplementation(async (request) => ({ ok: true, headOid: request.headOid, baseline: BASELINE }));
        pickBeforeOpening();
        renderCode(transport);

        expect(await screen.findByRole("alert")).toHaveTextContent("Review lookup failed.");
        expect(usePullRequestCommitsStore.getState().selected[IDENTITY_KEY]).toEqual({ kind: "since_review" });
        expect(screen.getByRole("button", { name: "Comparison: Since your last review" })).toBeVisible();
        expect(screen.queryByTestId("diff-seam")).not.toBeInTheDocument();

        await userEvent.click(screen.getByRole("button", { name: "Retry" }));

        await waitFor(() => expect(screen.getByTestId("diff-seam")).toHaveAttribute("data-since", "yes"));
        await waitFor(() => expect(seamPaths()).toEqual(["apps/web/src/view.ts"]));
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      });
    });

    it("is not offered when GitHub reports nothing to review since", async () => {
      renderCode(serve({ baseline: null }).transport);
      await waitFor(() => expect(seamPaths()).toHaveLength(3));
      await userEvent.click(screen.getByRole("button", { name: /^Comparison:/ }));
      await screen.findAllByRole("option");

      expect(screen.queryByRole("option", { name: /Since your last review/ })).not.toBeInTheDocument();
    });

    describe("GitHub's 300-file comparison cap", () => {
      // The server caps the count at 300, so a comparison of exactly 300 files and one of more both arrive as 300.
      it("warns that the list may be incomplete at 300 files and links to GitHub", async () => {
        renderCode(serve({ baseline: { ...BASELINE, changedFiles: 300 }, rangeFilesFor: () => NET_FILES }).transport);
        await waitFor(() => expect(seamPaths()).toHaveLength(3));
        await pickSinceReview();

        expect(await screen.findByText("This list may be incomplete")).toBeVisible();
        expect(screen.getByRole("link", { name: "Open on GitHub" })).toHaveAttribute(
          "href",
          `${DETAIL.url}/files/${BASELINE.oid}..${HEAD_OID}`,
        );
      });

      it("shows no notice for 299 files", async () => {
        renderCode(serve({ baseline: { ...BASELINE, changedFiles: 299 }, rangeFilesFor: () => NET_FILES }).transport);
        await waitFor(() => expect(seamPaths()).toHaveLength(3));
        await pickSinceReview();
        await waitFor(() => expect(seamPaths()).toEqual(["apps/web/src/view.ts"]));

        expect(screen.queryByText("This list may be incomplete")).not.toBeInTheDocument();
      });
    });
  });

  describe("file tree", () => {
    it("starts shown on the Pull requests screen and hidden in the right panel, and toggles", async () => {
      const screenSide = serve();
      renderCode(screenSide.transport, "screen");
      expect(await screen.findByRole("navigation", { name: "Changed files" })).toBeVisible();
      await userEvent.click(screen.getByRole("button", { name: "Hide file tree" }));
      expect(screen.queryByRole("navigation", { name: "Changed files" })).not.toBeInTheDocument();
      await userEvent.click(screen.getByRole("button", { name: "Show file tree" }));
      expect(screen.getByRole("navigation", { name: "Changed files" })).toBeVisible();
      cleanup();

      renderCode(serve().transport, "panel");
      await screen.findByTestId("diff-seam");
      expect(screen.queryByRole("navigation", { name: "Changed files" })).not.toBeInTheDocument();
      await userEvent.click(screen.getByRole("button", { name: "Show file tree" }));
      expect(screen.getByRole("navigation", { name: "Changed files" })).toBeVisible();
    });

    it("remembers each surface's toggle across tab switches without touching the other surface", async () => {
      renderCode(serve().transport, "screen");
      await userEvent.click(await screen.findByRole("button", { name: "Hide file tree" }));
      cleanup();

      renderCode(serve().transport, "panel");
      await userEvent.click(await screen.findByRole("button", { name: "Show file tree" }));
      cleanup();

      // Each surface comes back as the viewer left it.
      renderCode(serve().transport, "screen");
      await screen.findByTestId("diff-seam");
      expect(screen.queryByRole("navigation", { name: "Changed files" })).not.toBeInTheDocument();
      cleanup();
      renderCode(serve().transport, "panel");
      expect(await screen.findByRole("navigation", { name: "Changed files" })).toBeVisible();
    });

    it("joins a chain of single-child folders, puts folders first and collapses a folder", async () => {
      renderCode(serve().transport);
      const tree = await screen.findByRole("tree", { name: "Changed files tree" });
      await within(tree).findByRole("treeitem", { name: /store\.ts/ });

      const names = within(tree)
        .getAllByRole("treeitem")
        .map((item) => item.getAttribute("aria-label"));
      expect(names[0]).toBe("apps/web/src");
      expect(names).toContain("docs");
      expect(names.indexOf("docs")).toBeLessThan(names.indexOf("docs/guide.md"));

      await userEvent.click(within(tree).getByRole("treeitem", { name: "apps/web/src" }));
      expect(within(tree).queryByRole("treeitem", { name: /store\.ts/ })).not.toBeInTheDocument();
      expect(within(tree).getByRole("treeitem", { name: "docs/guide.md" })).toBeVisible();
    });

    it("filters by path and says when nothing matches", async () => {
      renderCode(serve().transport);
      const tree = await screen.findByRole("tree", { name: "Changed files tree" });
      await within(tree).findByRole("treeitem", { name: /guide\.md/ });

      await userEvent.type(screen.getByRole("textbox", { name: "Filter files" }), "guide");
      expect(within(await screen.findByRole("listbox", { name: "Matching files" })).getAllByRole("option")).toHaveLength(1);
      expect(screen.getByRole("option", { name: "docs/guide.md" })).toBeVisible();
      expect(screen.queryByRole("option", { name: /store\.ts/ })).not.toBeInTheDocument();

      await userEvent.clear(screen.getByRole("textbox", { name: "Filter files" }));
      await userEvent.type(screen.getByRole("textbox", { name: "Filter files" }), "zzz");
      expect(screen.getByText("No file matches")).toBeVisible();
    });

    it("opens the file picked from the search results with the arrow keys and Enter", async () => {
      renderCode(serve().transport);
      await screen.findByRole("tree", { name: "Changed files tree" });

      await userEvent.type(screen.getByRole("textbox", { name: "Filter files" }), "ts");
      // Both .ts files match; the shorter path ranks first, so one ArrowDown reaches store.ts.
      expect(screen.getByRole("option", { name: "apps/web/src/view.ts" })).toHaveAttribute("aria-selected", "true");
      await userEvent.keyboard("{ArrowDown}{Enter}");

      await waitFor(() => expect(seam.targets.map((item) => item.path)).toEqual(["apps/web/src/store.ts"]));
    });

    it("shows each file's thread count and Viewed tick", async () => {
      renderCode(serve({ viewed: ["docs/guide.md"] }).transport);
      expect(await screen.findByRole("treeitem", { name: "apps/web/src/store.ts, 1 review thread" })).toBeVisible();
      expect(await screen.findByRole("treeitem", { name: "docs/guide.md, viewed" })).toBeVisible();
      expect(screen.getByRole("treeitem", { name: "apps/web/src/view.ts" })).toBeVisible();
    });

    it("selecting a file expands it, loads its patch and asks the diff to scroll to it", async () => {
      const { transport, patch } = serve();
      renderCode(transport);
      await userEvent.click(await screen.findByRole("treeitem", { name: "docs/guide.md" }));

      await waitFor(() => expect(seam.targets.map((item) => item.path)).toEqual(["docs/guide.md"]));
      expect(seam.targets[0]?.threadId).toBeUndefined();
      const entries = usePullRequestCodeStore.getState().entries;
      const entry = entries[usePullRequestCodeStore.getState().activeSnapshotKey ?? ""];
      expect(entry?.expandedPaths["docs/guide.md"]).toBe(true);
      await waitFor(() => expect(patch).toHaveBeenCalledWith(expect.objectContaining({ locator: "loc_docs/guide.md" })));
    });
  });

  describe("Show in Code", () => {
    it("returns to All commits, expands the file and reveals the thread", async () => {
      const { transport } = serve();
      renderCode(transport);
      await waitFor(() => expect(screen.getByTestId("diff-seam")).toHaveAttribute("data-threads", "1"));
      await pickCommit("Document the view");
      await waitFor(() => expect(screen.getByTestId("diff-seam")).toHaveAttribute("data-commit", fixtureOid(2)));

      act(() => {
        usePullRequestCodeRevealStore.getState().show({
          identityKey: IDENTITY_KEY,
          path: "apps/web/src/store.ts",
          threadId: "THREAD_1",
        });
      });

      await waitFor(() => expect(screen.getByTestId("diff-seam")).toHaveAttribute("data-commit", "all"));
      await waitFor(() => expect(seam.targets).toHaveLength(1));
      expect(seam.targets[0]).toMatchObject({ path: "apps/web/src/store.ts", threadId: "THREAD_1" });
      const entry = usePullRequestCodeStore.getState().entries[usePullRequestCodeStore.getState().activeSnapshotKey ?? ""];
      expect(entry?.expandedPaths["apps/web/src/store.ts"]).toBe(true);
      // The request is spent once the diff placed it, so a later visit does not scroll again.
      await waitFor(() => expect(usePullRequestCodeRevealStore.getState().request).toBeNull());
    });
  });

  describe("Viewed progress", () => {
    it("reads the marks GitHub holds, folds those files, and reports N of M viewed after a reload", async () => {
      renderCode(serve({ viewed: ["docs/guide.md"] }).transport);
      expect(await screen.findByText("1 of 3 viewed")).toBeVisible();
      await waitFor(() => {
        const entry = usePullRequestCodeStore.getState().entries[usePullRequestCodeStore.getState().activeSnapshotKey ?? ""];
        expect(entry?.expandedPaths["docs/guide.md"]).toBeUndefined();
        expect(entry?.expandedPaths["apps/web/src/store.ts"]).toBe(true);
      });
    });

    it("keeps a viewed file open after the viewer reopens it and comes back to Code", async () => {
      const { transport } = serve({ viewed: ["docs/guide.md"] });
      const view = renderCode(transport);
      const openPaths = () => {
        const state = usePullRequestCodeStore.getState();
        return Object.keys(state.entries[state.activeSnapshotKey ?? ""]?.expandedPaths ?? {});
      };
      await waitFor(() => expect(openPaths()).toEqual(["apps/web/src/store.ts"]));

      act(() => usePullRequestCodeStore.getState().revealPath("docs/guide.md"));
      expect(openPaths()).toContain("docs/guide.md");

      // Summary and Code are sibling tabs, so leaving Code unmounts it and returning mounts a new one.
      view.unmount();
      renderCode(transport);
      await waitFor(() => expect(screen.getByTestId("diff-seam")).toBeVisible());
      await act(async () => {});

      expect(openPaths()).toContain("docs/guide.md");
    });
  });

  describe("file tree width", () => {
    const treeSeam = () => screen.getByRole("separator", { name: "Resize file tree" });
    const treeWidth = () => Number(treeSeam().getAttribute("aria-valuenow"));

    beforeEach(() => {
      // jsdom has no pointer capture; the seam only needs the call to succeed.
      HTMLElement.prototype.setPointerCapture = () => {};
    });

    afterEach(() => vi.restoreAllMocks());

    it("opens at today's width on each surface", async () => {
      const { transport } = serve();
      renderCode(transport, "screen");
      await waitFor(() => expect(seamPaths()).toHaveLength(3));
      expect(treeWidth()).toBe(240);
      cleanup();

      usePullRequestFileTreeStore.getState().toggle("panel");
      renderCode(transport, "panel");
      await waitFor(() => expect(seamPaths()).toHaveLength(3));
      expect(treeWidth()).toBe(200);
    });

    it("follows the arrow keys and a drag, and stops at the minimum", async () => {
      renderCode(serve().transport);
      await waitFor(() => expect(seamPaths()).toHaveLength(3));

      fireEvent.keyDown(treeSeam(), { key: "ArrowRight" });
      expect(treeWidth()).toBe(248);

      fireEvent.pointerDown(treeSeam(), { button: 0, pointerId: 1, clientX: 248 });
      fireEvent.pointerMove(treeSeam(), { pointerId: 1, clientX: 308 });
      expect(treeWidth()).toBe(308);
      fireEvent.pointerMove(treeSeam(), { pointerId: 1, clientX: 20 });
      expect(treeWidth()).toBe(160);
      fireEvent.pointerUp(treeSeam(), { pointerId: 1, clientX: 20 });

      fireEvent.keyDown(treeSeam(), { key: "ArrowLeft" });
      expect(treeWidth()).toBe(160);
    });

    it("leaves the diff at least 240px when the pane is measured", async () => {
      vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({ width: 800 } as DOMRect);
      renderCode(serve().transport);
      await waitFor(() => expect(seamPaths()).toHaveLength(3));
      expect(treeSeam()).toHaveAttribute("aria-valuemax", "560");

      fireEvent.pointerDown(treeSeam(), { button: 0, pointerId: 1, clientX: 240 });
      fireEvent.pointerMove(treeSeam(), { pointerId: 1, clientX: 700 });

      expect(treeWidth()).toBe(560);
    });

    it("never draws the tree narrower than its old fixed width in a narrow pane, and still lets it widen", async () => {
      // The Pull requests screen's detail pane measured about 520px wide in the running app.
      vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({ width: 520 } as DOMRect);
      renderCode(serve().transport, "screen");
      await waitFor(() => expect(seamPaths()).toHaveLength(3));
      expect(treeWidth()).toBe(240);
      expect(treeSeam()).toHaveAttribute("aria-valuemax", "280");

      fireEvent.pointerDown(treeSeam(), { button: 0, pointerId: 1, clientX: 240 });
      fireEvent.pointerMove(treeSeam(), { pointerId: 1, clientX: 400 });

      expect(treeWidth()).toBe(280);
    });

    it("keeps the width after Code is left and opened again, apart for the panel and the screen", async () => {
      const { transport } = serve();
      const view = renderCode(transport, "screen");
      await waitFor(() => expect(seamPaths()).toHaveLength(3));
      fireEvent.keyDown(treeSeam(), { key: "ArrowRight" });
      fireEvent.keyDown(treeSeam(), { key: "ArrowRight" });
      expect(treeWidth()).toBe(256);
      view.unmount();

      renderCode(transport, "screen");
      await waitFor(() => expect(seamPaths()).toHaveLength(3));
      expect(treeWidth()).toBe(256);
      cleanup();

      usePullRequestFileTreeStore.getState().toggle("panel");
      renderCode(transport, "panel");
      await waitFor(() => expect(seamPaths()).toHaveLength(3));
      expect(treeWidth()).toBe(200);
    });

    it("returns to the default width on a double-click", async () => {
      renderCode(serve().transport);
      await waitFor(() => expect(seamPaths()).toHaveLength(3));
      fireEvent.keyDown(treeSeam(), { key: "ArrowRight" });

      fireEvent.doubleClick(treeSeam());

      expect(treeWidth()).toBe(240);
    });
  });
});
