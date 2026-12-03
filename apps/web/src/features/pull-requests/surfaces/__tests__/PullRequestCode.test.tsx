import type { PullRequestCapabilitiesResult, PullRequestFile, PullRequestDetail, PullRequestFilesResult, PullRequestGetResult, PullRequestIdentity,PullRequestReviewThread } from "@mcode/contracts/pull-requests";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  getPullRequestDetailKey,
  usePullRequestDetailStore,
} from "@/features/pull-requests/state/pullRequestDetailStore";
import { usePullRequestCodeStore } from "@/features/pull-requests/state/pullRequestCodeStore";
import { usePullRequestStore } from "@/features/pull-requests/state/pullRequestStore";
import { mockTransport } from "@/__tests__/mocks/transport";
import type { PullRequestTransport } from "@/transport/pull-requests";

vi.mock("@/transport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/transport")>()),
  getTransport: () => mockTransport,
}));

vi.mock("../PullRequestDiffViewport", () => ({
  PullRequestDiffViewport: ({
    files,
    reviewThreads,
    commentsComplete,
    baseOid,
    headOid,
  }: {
    files: PullRequestFile[];
    reviewThreads: PullRequestReviewThread[];
    commentsComplete: boolean;
    baseOid: string;
    headOid: string;
  }) => (
    <div
      data-testid="code-viewport-seam"
      data-files={files.length}
      data-threads={reviewThreads.length}
      data-comments-complete={String(commentsComplete)}
      data-base={baseOid}
      data-head={headOid}
    />
  ),
}));

import { PullRequestCode } from "../PullRequestCode";
import { createMockPullRequestChecks } from "@mcode/contracts/testing";

const IDENTITY: PullRequestIdentity = {
  provider: "github",
  repositoryNodeId: "REPO_1",
  owner: "Mzeey-Empire",
  repository: "mcode",
  number: 42,
};
const IDENTITY_KEY = getPullRequestDetailKey(IDENTITY);
const BASE_OID = "a".repeat(40);
const HEAD_OID = "b".repeat(40);
const FRESHNESS = {
  snapshotVersion: "snapshot-1",
  fetchedAt: "2026-07-11T12:00:00.000Z",
  staleAt: "2026-07-11T12:00:30.000Z",
  boundedData: null,
} as const;

const DETAIL: PullRequestDetail = {
  identity: IDENTITY,
  providerNodeId: "PR_1",
  url: "https://github.com/Mzeey-Empire/mcode/pull/42",
  title: "Review Code",
  body: "",
  author: null,
  state: "open",
  readiness: "ready",
  head: {
    owner: "Mzeey-Empire",
    repository: "mcode",
    name: "feature",
    oid: HEAD_OID,
  },
  base: {
    owner: "Mzeey-Empire",
    repository: "mcode",
    name: "main",
    oid: BASE_OID,
  },
  additions: 2,
  deletions: 1,
  changedFiles: 1,
  createdAt: FRESHNESS.fetchedAt,
  updatedAt: FRESHNESS.fetchedAt,
  mergeability: "mergeable",
  mergeMethods: ["merge", "squash"],
  defaultMergeMethod: "squash",
  reviewDecision: "review_required",
  reviewers: [],
  checks: createMockPullRequestChecks("passing"),
  checkCount: 1,
  commentCount: 0,
  reviewThreadCount: 0,
};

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

function filesResult(
  items: PullRequestFile[],
  nextCursor: string | null = null,
): PullRequestFilesResult {
  return {
    ok: true,
    items,
    nextCursor,
    baseOid: BASE_OID,
    headOid: HEAD_OID,
    ...FRESHNESS,
  };
}

function thread(index: number): PullRequestReviewThread {
  return {
    kind: "review_thread",
    providerNodeId: `THREAD_${index}`,
    path: file(1).path,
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
    createdAt: `2026-07-11T12:00:0${index}.000Z`,
    updatedAt: `2026-07-11T12:00:0${index}.000Z`,
    totalCount: 0,
    comments: [],
  };
}

function commentsResult(
  items: PullRequestReviewThread[],
  nextCursor: string | null,
): PullRequestGetResult {
  return {
    ok: true,
    resource: "comments",
    items,
    nextCursor,
    ...FRESHNESS,
  };
}

function fakeTransport(
  overrides: Partial<PullRequestTransport> = {},
): PullRequestTransport {
  const base: PullRequestTransport = {
    getCapabilities: vi.fn().mockResolvedValue({ ok: false }),
    list: vi.fn().mockResolvedValue({ ok: false }),
    get: vi.fn().mockResolvedValue(commentsResult([], null)),
    timeline: vi.fn().mockResolvedValue({ ok: false }),
    files: vi.fn().mockResolvedValue(filesResult([file(1)])),
    patch: vi.fn().mockResolvedValue({ ok: false }),
    cancel: vi.fn().mockResolvedValue({ ok: true, cancelled: true }),
  };
  return { ...base, ...overrides };
}

function renderCode(transport: PullRequestTransport, isNarrow = false) {
  usePullRequestDetailStore.getState().open("screen", IDENTITY, transport);
  return render(
    <PullRequestCode
      identity={IDENTITY}
      identityKey={IDENTITY_KEY}
      baseOid={BASE_OID}
      headOid={HEAD_OID}
      isNarrow={isNarrow}
      transport={transport}
      detail={DETAIL}
    />,
  );
}

describe("PullRequestCode", () => {
  beforeEach(() => {
    usePullRequestCodeStore.setState({
      entries: {},
      patches: {},
      activeSnapshotKey: null,
    });
    usePullRequestDetailStore.setState({ entries: {}, surfaces: {} });
    usePullRequestStore.setState({
      viewer: {
        status: "ready",
        viewer: {
          providerNodeId: "VIEWER_1",
          login: "reviewer",
          avatarUrl: null,
          profileUrl: null,
        },
      },
    });
  });

  it("loads files with both OIDs and exhausts review threads without opening Summary", async () => {
    const get = vi
      .fn()
      .mockImplementation(async (request) =>
        request.cursor
          ? commentsResult([thread(2)], null)
          : commentsResult([thread(1)], "comments-2"),
      );
    const files = vi.fn().mockResolvedValue(filesResult([file(1)]));
    const transport = fakeTransport({ get, files });
    renderCode(transport);

    const viewport = await screen.findByTestId("code-viewport-seam");
    await waitFor(() =>
      expect(viewport).toHaveAttribute("data-comments-complete", "true"),
    );
    expect(viewport).toHaveAttribute("data-files", "1");
    expect(viewport).toHaveAttribute("data-threads", "2");
    expect(viewport).toHaveAttribute("data-base", BASE_OID);
    expect(viewport).toHaveAttribute("data-head", HEAD_OID);
    expect(get).toHaveBeenCalledTimes(2);
    expect(
      get.mock.calls.every(([request]) => request.resource === "comments"),
    ).toBe(true);
    expect(files).toHaveBeenCalledWith(
      expect.objectContaining({ baseOid: BASE_OID, headOid: HEAD_OID }),
    );
  });

  it("continues top-level review threads while preserving embedded-comment bounds", async () => {
    const get = vi
      .fn()
      .mockResolvedValueOnce({
        ...commentsResult([thread(1)], "comments-2"),
        boundedData: { reason: "record_limit" as const },
      })
      .mockResolvedValueOnce(commentsResult([thread(2)], null));
    const transport = fakeTransport({ get });
    renderCode(transport);

    const viewport = await screen.findByTestId("code-viewport-seam");
    await waitFor(() => expect(viewport).toHaveAttribute("data-threads", "2"));
    expect(viewport).toHaveAttribute("data-comments-complete", "false");
    expect(get).toHaveBeenCalledTimes(2);
  });

  it("stops review-thread pagination when GitHub repeats a cursor", async () => {
    const get = vi
      .fn()
      .mockImplementation(async (request) =>
        request.cursor
          ? commentsResult([thread(2)], "comments-repeat")
          : commentsResult([thread(1)], "comments-repeat"),
      );
    const transport = fakeTransport({ get });
    renderCode(transport);

    const viewport = await screen.findByTestId("code-viewport-seam");
    expect(
      await screen.findByText(
        "Review thread loading stopped because GitHub repeated a page cursor. Some threads may be missing.",
      ),
    ).toBeVisible();
    expect(viewport).toHaveAttribute("data-threads", "2");
    expect(viewport).toHaveAttribute("data-comments-complete", "false");
    expect(get).toHaveBeenCalledTimes(2);
  });

  it("recovers a failed append cursor after a root comments refresh", async () => {
    const get = vi
      .fn()
      .mockResolvedValueOnce(commentsResult([thread(1)], "comments-retry"))
      .mockResolvedValueOnce({
        ok: false,
        error: { code: "remote_unavailable", message: "Append failed" },
      })
      .mockResolvedValueOnce(commentsResult([thread(1)], "comments-retry"))
      .mockResolvedValueOnce(commentsResult([thread(2)], null));
    const transport = fakeTransport({ get });
    renderCode(transport);

    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    await act(async () => {
      await usePullRequestDetailStore.getState().loadComments(IDENTITY_KEY, { transport });
    });

    const viewport = await screen.findByTestId("code-viewport-seam");
    await waitFor(() => expect(viewport).toHaveAttribute("data-threads", "2"));
    expect(viewport).toHaveAttribute("data-comments-complete", "true");
    expect(
      screen.queryByText(
        "Review thread loading stopped because GitHub repeated a page cursor. Some threads may be missing.",
      ),
    ).not.toBeInTheDocument();
    expect(get).toHaveBeenCalledTimes(4);
  });

  it("starts a fresh cursor generation after replacing stalled root comments", async () => {
    const get = vi
      .fn()
      .mockResolvedValueOnce(commentsResult([thread(1)], "comments-repeat"))
      .mockResolvedValueOnce(commentsResult([thread(2)], "comments-repeat"))
      .mockResolvedValueOnce(commentsResult([thread(1)], "comments-repeat"))
      .mockResolvedValueOnce(commentsResult([thread(2)], null));
    const transport = fakeTransport({ get });
    renderCode(transport);

    expect(
      await screen.findByText(
        "Review thread loading stopped because GitHub repeated a page cursor. Some threads may be missing.",
      ),
    ).toBeVisible();
    await act(async () => {
      await usePullRequestDetailStore.getState().loadComments(IDENTITY_KEY, { transport });
    });

    const viewport = await screen.findByTestId("code-viewport-seam");
    await waitFor(() =>
      expect(viewport).toHaveAttribute("data-comments-complete", "true"),
    );
    expect(
      screen.queryByText("Review thread loading stopped"),
    ).not.toBeInTheDocument();
    expect(get).toHaveBeenCalledTimes(4);
  });

  it("keeps orphan review context visible when the ready file view is empty", async () => {
    const removedThread: PullRequestReviewThread = {
      ...thread(1),
      providerNodeId: "THREAD_REMOVED",
      path: "src/removed.ts",
      isOutdated: true,
    };
    const transport = fakeTransport({
      files: vi.fn().mockResolvedValue(filesResult([])),
      get: vi.fn().mockResolvedValue(commentsResult([removedThread], null)),
    });
    renderCode(transport);

    const viewport = await screen.findByTestId("code-viewport-seam");
    expect(viewport).toHaveAttribute("data-files", "0");
    expect(viewport).toHaveAttribute("data-threads", "1");
    // The resizable panel keeps its own, empty, resize announcer beside this one.
    expect(screen.getAllByRole("status").map((region) => region.textContent)).toContain(
      "No changed files match this view.",
    );
  });
  describe("when the GitHub viewer lookup fails", () => {
    const allowed = { allowed: true } as const;
    const viewerFound: PullRequestCapabilitiesResult = {
      ok: true,
      viewer: { providerNodeId: "VIEWER_2", login: "reviewer", avatarUrl: null, profileUrl: null },
      capabilities: {
        read: allowed,
        teamRequests: allowed,
        comment: allowed,
        review: allowed,
        readiness: allowed,
        close: allowed,
        merge: allowed,
        reviewWorktree: allowed,
      },
      fetchedAt: FRESHNESS.fetchedAt,
      staleAt: "2099-07-11T12:00:30.000Z",
    };

    it("says why instead of loading forever, and loads Code once Retry finds the viewer", async () => {
      usePullRequestStore.getState().reset();
      const getCapabilities = vi
        .fn()
        .mockResolvedValueOnce({ ok: false, error: { code: "unauthenticated", message: "GitHub token expired" } })
        .mockResolvedValueOnce(viewerFound);
      renderCode(fakeTransport({ getCapabilities }));

      expect(await screen.findByRole("alert")).toHaveTextContent("GitHub token expired");
      expect(screen.queryByText("Loading GitHub viewer context")).not.toBeInTheDocument();
      expect(screen.queryByTestId("code-viewport-seam")).not.toBeInTheDocument();

      await userEvent.click(screen.getByRole("button", { name: "Retry" }));

      expect(await screen.findByTestId("code-viewport-seam")).toBeVisible();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(getCapabilities).toHaveBeenCalledTimes(2);
    });
  });
});
