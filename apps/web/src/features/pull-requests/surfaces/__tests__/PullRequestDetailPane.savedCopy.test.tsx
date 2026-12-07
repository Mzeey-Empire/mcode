import type {
  PullRequestCapabilitiesResult,
  PullRequestDetail,
  PullRequestGetResult,
} from "@mcode/contracts/pull-requests";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockTransport } from "@/__tests__/mocks/transport";
import { clearAttachmentTransportWsUrlCache, setAttachmentTransportWsUrl } from "@/lib/attachment-url";
import { usePullRequestCodeStore } from "@/features/pull-requests/state/pullRequestCodeStore";
import { getPullRequestDetailKey, usePullRequestDetailStore } from "@/features/pull-requests/state/pullRequestDetailStore";
import { usePullRequestMutationStore } from "@/features/pull-requests/state/pullRequestMutationStore";
import { createSavedCopyStore, setSavedCopyStoreForTests } from "@/features/pull-requests/state/pullRequestSavedCopies";
import { resetPullRequestSavedCopySyncForTests } from "@/features/pull-requests/state/pullRequestSavedCopySync";
import { usePullRequestStore } from "@/features/pull-requests/state/pullRequestStore";
import type { PullRequestMutationTransport } from "@/transport/pull-request-mutations";
import type { PullRequestTransport } from "@/transport/pull-requests";
import { createDetailGetResult, createPullRequestDetail, createPullRequestMergeState, pullRequestFreshness } from "../../__tests__/fixtures";
import { createMemorySavedCopyBackend } from "../../state/__tests__/memorySavedCopyBackend";
import { GITHUB_HOST, TEST_WS_URL, makeSavedCopy } from "../../state/__tests__/savedCopyFixtures";

vi.mock("@/transport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/transport")>()),
  getTransport: () => mockTransport,
}));

vi.mock("../PullRequestCode", () => ({
  PullRequestCode: () => <div data-testid="pull-request-code-panel" />,
}));

import { PullRequestDetailPane } from "../PullRequestDetailPane";

const THREAD_ID = "thread-1";
const VIEWER_NODE_ID = "viewer-node";
const unavailableRead = { ok: false, error: { code: "remote_unavailable", message: "GitHub is unreachable." } } as const;

function capabilitiesResult(): PullRequestCapabilitiesResult {
  const allowed = { allowed: true } as const;
  return {
    ok: true,
    viewer: { providerNodeId: VIEWER_NODE_ID, login: "octocat", avatarUrl: null, profileUrl: null },
    host: GITHUB_HOST,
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
    fetchedAt: "2026-07-11T12:00:00.000Z",
    staleAt: "2099-07-11T12:00:30.000Z",
  };
}

function transportReading(detail: () => Promise<PullRequestGetResult> | PullRequestGetResult): PullRequestTransport {
  return {
    getCapabilities: vi.fn().mockResolvedValue(capabilitiesResult()),
    list: vi.fn().mockResolvedValue({ ok: false }),
    get: vi.fn().mockImplementation(async (request) => {
      if (request.resource === "detail") return detail();
      if (request.resource === "checks" || request.resource === "comments") {
        return { ok: true, resource: request.resource, items: [], nextCursor: null, ...pullRequestFreshness() };
      }
      return unavailableRead;
    }),
    timeline: vi.fn().mockResolvedValue(unavailableRead),
    files: vi.fn().mockResolvedValue({ ok: false }),
    patch: vi.fn().mockResolvedValue({ ok: false }),
    cancel: vi.fn().mockResolvedValue({ ok: true, cancelled: false }),
  };
}

function mutationTransport(): PullRequestMutationTransport {
  const unavailable = vi.fn().mockResolvedValue(unavailableRead);
  return {
    postComment: unavailable,
    submitReview: unavailable,
    setReadiness: unavailable,
    close: unavailable,
    reopen: unavailable,
    setThreadResolved: unavailable,
    replyToThread: unavailable,
    merge: unavailable,
    enableAutoMerge: unavailable,
    disableAutoMerge: unavailable,
    requestReview: unavailable,
    removeReviewRequest: unavailable,
    addLabel: unavailable,
    removeLabel: unavailable,
    mergeStack: unavailable,
  };
}

/** The pane opened on a pull request it knows only by identity, as after a restart. */
function renderRevisit(identity: PullRequestDetail["identity"], transport: PullRequestTransport) {
  usePullRequestDetailStore.getState().open(`thread:${THREAD_ID}`, identity, transport);
  return render(
    <PullRequestDetailPane
      identityKey={getPullRequestDetailKey(identity)}
      known={null}
      placement="panel"
      ownRepository={`${identity.owner}/${identity.repository}`}
      threadId={THREAD_ID}
      isNarrow={false}
      onClose={vi.fn()}
      transport={transport}
      mutationTransport={mutationTransport()}
    />,
  );
}

describe("PullRequestDetailPane revisited after a restart", () => {
  const visitedAt = new Date("2026-07-11T12:00:00.000Z").getTime();
  const mergeable = createPullRequestDetail({ title: "Saved title", mergeState: createPullRequestMergeState() });

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(visitedAt);
    const backend = createMemorySavedCopyBackend();
    const store = createSavedCopyStore(backend);
    await store.save(makeSavedCopy(VIEWER_NODE_ID, { detail: mergeable }));
    setSavedCopyStoreForTests(store);
    setAttachmentTransportWsUrl(TEST_WS_URL);
    usePullRequestDetailStore.setState({ entries: {}, surfaces: {} });
    usePullRequestCodeStore.setState({ entries: {}, patches: {}, activeSnapshotKey: null });
    usePullRequestMutationStore.setState({ lanes: {}, commentDrafts: {} });
    usePullRequestStore.getState().reset();
  });

  afterEach(() => {
    cleanup();
    resetPullRequestSavedCopySyncForTests();
    setSavedCopyStoreForTests(undefined);
    clearAttachmentTransportWsUrlCache();
    vi.useRealTimers();
  });

  it("shows the saved pull request in place of the skeleton and holds Merge until GitHub confirms it", async () => {
    let answer!: (result: PullRequestGetResult) => void;
    const live = new Promise<PullRequestGetResult>((resolve) => {
      answer = resolve;
    });
    renderRevisit(mergeable.identity, transportReading(() => live));

    expect(await screen.findByRole("link", { name: /Saved title/ })).toBeVisible();
    expect(screen.queryByRole("status", { name: "Loading pull request detail" })).not.toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "Squash and merge" })).toBeDisabled();

    await act(async () => {
      answer(createDetailGetResult(createPullRequestDetail({ title: "Live title", mergeState: createPullRequestMergeState() })));
    });

    expect(await screen.findByRole("link", { name: /Live title/ })).toBeVisible();
    await waitFor(() => expect(screen.getByRole("button", { name: "Squash and merge" })).toBeEnabled());
  });

  it("labels the saved copy and its age when GitHub cannot be reached, and Retry brings the live pull request", async () => {
    const user = userEvent.setup();
    const liveDetail = createPullRequestDetail({ title: "Live title", mergeState: createPullRequestMergeState() });
    let online = false;
    renderRevisit(
      mergeable.identity,
      transportReading(() => (online ? createDetailGetResult(liveDetail) : (unavailableRead as unknown as PullRequestGetResult))),
    );

    const strip = (await screen.findByText("Couldn’t refresh · saved copy from 1h ago")).closest<HTMLElement>('[role="status"]')!;
    expect(screen.getByRole("link", { name: /Saved title/ })).toBeVisible();
    expect(screen.queryByRole("status", { name: "Loading pull request detail" })).not.toBeInTheDocument();

    online = true;
    await user.click(within(strip).getByRole("button", { name: "Retry" }));

    expect(await screen.findByRole("link", { name: /Live title/ })).toBeVisible();
    await waitFor(() => expect(screen.queryByText(/Couldn’t refresh/)).not.toBeInTheDocument());
  });
});
