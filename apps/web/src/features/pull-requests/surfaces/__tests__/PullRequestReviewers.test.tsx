import type { PullRequestDetail, PullRequestReviewerCandidatesResult, PullRequestReviewerTarget } from "@mcode/contracts/pull-requests";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockTransport } from "@/__tests__/mocks/transport";
import { TooltipProvider } from "@/components/ui/tooltip";
import { getPullRequestDetailKey, usePullRequestDetailStore } from "@/features/pull-requests/state/pullRequestDetailStore";
import { usePullRequestMutationStore } from "@/features/pull-requests/state/pullRequestMutationStore";
import type { PullRequestMutationTransport } from "@/transport/pull-request-mutations";
import type { PullRequestTransport } from "@/transport/pull-requests";
import { createDetailGetResult, createPullRequestDetail } from "../../__tests__/fixtures";
import { PullRequestReviewers } from "../PullRequestReviewers";
import { buildPullRequestMutationExpected } from "../PullRequestMutationError";

vi.mock("@/transport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/transport")>()),
  getTransport: () => mockTransport,
}));

const reviewerCandidates = vi.mocked(mockTransport.getPullRequestReviewerCandidates);

function user(login: string): PullRequestReviewerTarget {
  return { kind: "user", actor: { providerNodeId: `U_${login}`, login, avatarUrl: null, profileUrl: null } };
}
const team: PullRequestReviewerTarget = { kind: "team", providerNodeId: "T_core", organization: "acme", slug: "core" };

function candidates(...targets: PullRequestReviewerTarget[]): PullRequestReviewerCandidatesResult {
  return { ok: true, candidates: targets, teamsOmitted: false, fetchedAt: "2026-07-12T12:00:00.000Z" };
}

function readTransport(detail: PullRequestDetail): PullRequestTransport {
  return {
    getCapabilities: vi.fn().mockResolvedValue({ ok: false }),
    list: vi.fn().mockResolvedValue({ ok: false }),
    get: vi.fn().mockResolvedValue(createDetailGetResult(detail)),
    timeline: vi.fn().mockResolvedValue({ ok: false }),
    files: vi.fn().mockResolvedValue({ ok: false }),
    patch: vi.fn().mockResolvedValue({ ok: false }),
    cancel: vi.fn().mockResolvedValue({ ok: true, cancelled: false }),
  };
}

function mutations(overrides: Partial<PullRequestMutationTransport> = {}): PullRequestMutationTransport {
  const unavailable = vi.fn().mockResolvedValue({ ok: false, error: { code: "remote_unavailable", message: "offline" } });
  return {
    postComment: unavailable,
    submitReview: unavailable,
    setReadiness: unavailable,
    close: unavailable,
    reopen: unavailable,
    setThreadResolved: unavailable,
    replyToThread: unavailable,
    merge: unavailable,
    mergeStack: unavailable,
    enableAutoMerge: unavailable,
    disableAutoMerge: unavailable,
    requestReview: unavailable,
    removeReviewRequest: unavailable,
    addLabel: unavailable,
    removeLabel: unavailable,
    ...overrides,
  };
}

/** Reads the detail from the store like the Summary does, so an accepted write shows in the row. */
function ConnectedReviewers({ detail, mutationTransport, readTransport: reads }: {
  detail: PullRequestDetail;
  mutationTransport: PullRequestMutationTransport;
  readTransport: PullRequestTransport;
}) {
  const shown = usePullRequestDetailStore((state) => state.entries[getPullRequestDetailKey(detail.identity)]?.detail) ?? detail;
  return (
    <PullRequestReviewers
      detail={shown}
      expected={buildPullRequestMutationExpected(shown.providerNodeId, shown.state, shown.readiness, shown.base.oid, shown.head.oid)}
      mutationTransport={mutationTransport}
      readTransport={reads}
    />
  );
}

async function renderRow(detail: PullRequestDetail, mutationTransport = mutations()) {
  const reads = readTransport(detail);
  usePullRequestDetailStore.getState().open("screen", detail.identity, reads);
  await usePullRequestDetailStore.getState().loadDetail(getPullRequestDetailKey(detail.identity), reads);
  const view = render(
    <TooltipProvider delay={0}>
      <dl>
        <ConnectedReviewers detail={detail} mutationTransport={mutationTransport} readTransport={reads} />
      </dl>
    </TooltipProvider>,
  );
  return { ...view, reads };
}

async function openMenu() {
  const actor = userEvent.setup();
  await actor.click(screen.getByRole("button", { name: "Request review" }));
  return actor;
}

async function openList() {
  const actor = await openMenu();
  return { actor, list: await screen.findByRole("listbox") };
}

describe("PullRequestReviewers", () => {
  beforeEach(() => {
    usePullRequestMutationStore.setState({ lanes: {}, commentDrafts: {} });
    reviewerCandidates.mockReset();
  });

  afterEach(() => {
    cleanup();
    usePullRequestDetailStore.getState().reset();
  });

  it("lists each reviewer with the state of their review, and says None when nobody was asked", async () => {
    const detail = createPullRequestDetail({
      reviewers: [
        { target: user("reviewer"), state: "approved", submittedAt: "2026-07-11T12:00:00.000Z" },
        { target: user("grace"), state: "changes_requested", submittedAt: "2026-07-11T12:30:00.000Z" },
        { target: team, state: "requested", submittedAt: null },
      ],
    });
    const { unmount } = await renderRow(detail);

    const reviewerRow = (name: string) => screen.getByText(name).closest("li");
    expect(reviewerRow("reviewer")).toHaveTextContent("Approved");
    expect(reviewerRow("grace")).toHaveTextContent("Changes requested");
    expect(reviewerRow("acme/core")).toHaveTextContent("Review requested");
    unmount();

    await renderRow(createPullRequestDetail({ reviewers: [] }));
    expect(screen.getByText("None")).toBeVisible();
  });

  it("offers everyone but the author, with those already asked checked", async () => {
    const detail = createPullRequestDetail({
      author: { providerNodeId: "U_octocat", login: "octocat", avatarUrl: null, profileUrl: null },
      reviewers: [{ target: user("ada"), state: "requested", submittedAt: null }],
    });
    reviewerCandidates.mockResolvedValue(candidates(user("octocat"), user("ada"), user("grace"), team));
    await renderRow(detail);

    const { list } = await openList();

    expect(within(list).getAllByRole("option")).toHaveLength(3);
    expect(within(list).queryByRole("option", { name: /octocat/ })).not.toBeInTheDocument();
    expect(within(list).getByRole("option", { name: /grace/ })).toHaveAttribute("aria-selected", "false");
    expect(within(list).getByRole("option", { name: /acme\/core/ })).toBeVisible();
    expect(within(list).getByRole("option", { name: /ada/ })).toHaveAttribute("aria-selected", "true");
    expect(within(list).getByRole("option", { name: /ada/ })).not.toHaveAttribute("aria-disabled", "true");
    expect(list).toHaveAttribute("aria-multiselectable", "true");
    expect(reviewerCandidates).toHaveBeenCalledWith({ identity: detail.identity });
  });

  it("filters the candidates as the user types", async () => {
    reviewerCandidates.mockResolvedValue(candidates(user("ada"), user("grace"), team));
    await renderRow(createPullRequestDetail());
    const { actor } = await openList();

    await actor.type(screen.getByRole("combobox"), "gra");

    const options = within(await screen.findByRole("listbox")).getAllByRole("option");
    expect(options).toHaveLength(1);
    expect(options[0]).toHaveTextContent("grace");
  });

  it("requests the picked reviewer and shows them as requested in the row", async () => {
    const requestReview = vi.fn().mockImplementation(async (request) => ({
      ok: true, effect: "requestReview", idempotencyKey: request.idempotencyKey, reviewer: request.reviewer,
    }));
    reviewerCandidates.mockResolvedValue(candidates(user("ada"), user("grace")));
    const detail = createPullRequestDetail();
    const { reads } = await renderRow(detail, mutations({ requestReview }));
    // After a write the store refetches, and GitHub then reports the request.
    vi.mocked(reads.get).mockResolvedValue(createDetailGetResult({
      ...detail,
      reviewers: [{ target: user("ada"), state: "requested", submittedAt: null }],
    }));
    const { actor, list } = await openList();

    await actor.click(within(list).getByRole("option", { name: /ada/ }));

    expect(requestReview).toHaveBeenCalledWith(expect.objectContaining({
      identity: detail.identity,
      reviewer: user("ada"),
      expected: expect.objectContaining({ providerNodeId: detail.providerNodeId }),
    }));
    // The open menu hides the page behind it from the accessibility tree, so look the row up with hidden: true.
    const row = await screen.findByRole("list", { name: "Reviewers", hidden: true });
    expect(await within(row).findByText("Review requested")).toBeInTheDocument();
    expect(within(screen.getByRole("listbox")).getByRole("option", { name: /ada/ })).toHaveAttribute("aria-selected", "true");
  });

  it("shows a rejected request as a failure and does not mark the reviewer requested", async () => {
    const requestReview = vi.fn().mockResolvedValue({
      ok: false, error: { code: "forbidden", message: "GitHub refused the review request." },
    });
    reviewerCandidates.mockResolvedValue(candidates(user("ada")));
    await renderRow(createPullRequestDetail(), mutations({ requestReview }));
    const { actor, list } = await openList();

    await actor.click(within(list).getByRole("option", { name: /ada/ }));

    expect(await screen.findByRole("alert")).toHaveTextContent("GitHub refused the review request.");
    expect(within(screen.getByRole("listbox")).getByRole("option", { name: /ada/ })).toHaveAttribute("aria-selected", "false");
    expect(screen.queryByText("Review requested")).not.toBeInTheDocument();
  });

  describe("withdrawing a review request", () => {
    const asked = (...targets: PullRequestReviewerTarget[]) => createPullRequestDetail({
      reviewers: targets.map((target) => ({ target, state: "requested" as const, submittedAt: null })),
    });

    it("withdraws the request when a checked reviewer is picked, and clears their requested mark", async () => {
      const removeReviewRequest = vi.fn().mockImplementation(async (request) => ({
        ok: true, effect: "removeReviewRequest", idempotencyKey: request.idempotencyKey, reviewer: request.reviewer,
      }));
      const requestReview = vi.fn();
      reviewerCandidates.mockResolvedValue(candidates(user("ada"), user("grace")));
      const detail = asked(user("ada"), user("grace"));
      const { reads } = await renderRow(detail, mutations({ removeReviewRequest, requestReview }));
      // After the write the store refetches, and GitHub then reports only the other request.
      vi.mocked(reads.get).mockResolvedValue(createDetailGetResult({
        ...detail, reviewers: [{ target: user("grace"), state: "requested", submittedAt: null }],
      }));
      const { actor, list } = await openList();

      await actor.click(within(list).getByRole("option", { name: /ada/ }));

      expect(removeReviewRequest).toHaveBeenCalledWith(expect.objectContaining({
        identity: detail.identity,
        reviewer: user("ada"),
        expected: expect.objectContaining({ providerNodeId: detail.providerNodeId }),
      }));
      expect(requestReview).not.toHaveBeenCalled();
      const row = await screen.findByRole("list", { name: "Reviewers", hidden: true });
      expect(within(row).queryByText("ada")).not.toBeInTheDocument();
      expect(within(row).getByText("grace")).toBeInTheDocument();
      expect(within(screen.getByRole("listbox")).getByRole("option", { name: /ada/ })).toHaveAttribute("aria-selected", "false");
      expect(within(screen.getByRole("listbox")).getByRole("option", { name: /grace/ })).toHaveAttribute("aria-selected", "true");
    });

    it("shows a refused withdrawal as a failure and leaves the reviewer requested", async () => {
      const removeReviewRequest = vi.fn().mockResolvedValue({
        ok: false, error: { code: "forbidden", message: "GitHub refused the withdrawal." },
      });
      reviewerCandidates.mockResolvedValue(candidates(user("ada")));
      await renderRow(asked(user("ada")), mutations({ removeReviewRequest }));
      const { actor, list } = await openList();

      await actor.click(within(list).getByRole("option", { name: /ada/ }));

      expect(await screen.findByRole("alert")).toHaveTextContent("GitHub refused the withdrawal.");
      expect(within(screen.getByRole("listbox")).getByRole("option", { name: /ada/ })).toHaveAttribute("aria-selected", "true");
      const row = screen.getByRole("list", { name: "Reviewers", hidden: true });
      expect(within(row).getByText("Review requested")).toBeInTheDocument();
    });

    it("asks a reviewer who already reviewed again instead of withdrawing, because a submitted review is not withdrawable", async () => {
      const removeReviewRequest = vi.fn();
      const requestReview = vi.fn().mockImplementation(async (request) => ({
        ok: true, effect: "requestReview", idempotencyKey: request.idempotencyKey, reviewer: request.reviewer,
      }));
      reviewerCandidates.mockResolvedValue(candidates(user("ada")));
      await renderRow(
        createPullRequestDetail({ reviewers: [{ target: user("ada"), state: "approved", submittedAt: "2026-07-11T12:00:00.000Z" }] }),
        mutations({ removeReviewRequest, requestReview }),
      );
      const { actor, list } = await openList();
      expect(within(list).getByRole("option", { name: /ada/ })).toHaveAttribute("aria-selected", "false");

      await actor.click(within(list).getByRole("option", { name: /ada/ }));

      expect(requestReview).toHaveBeenCalledTimes(1);
      expect(removeReviewRequest).not.toHaveBeenCalled();
    });
  });

  it("shows a failed candidate read with a retry that reads again", async () => {
    reviewerCandidates.mockResolvedValueOnce({ ok: false, error: { code: "rate_limited", message: "Slow down." } });
    reviewerCandidates.mockResolvedValueOnce(candidates(user("ada")));
    await renderRow(createPullRequestDetail());
    const actor = await openMenu();

    expect(await screen.findByText("Could not load reviewers")).toBeVisible();
    expect(screen.getByText("Slow down.")).toBeVisible();
    await actor.click(screen.getByRole("button", { name: "Retry" }));

    expect(await screen.findByRole("option", { name: /ada/ })).toBeVisible();
    expect(reviewerCandidates).toHaveBeenCalledTimes(2);
  });

  it("says when teams could not be listed", async () => {
    reviewerCandidates.mockResolvedValue({
      ok: true, candidates: [user("ada")], teamsOmitted: true, fetchedAt: "2026-07-12T12:00:00.000Z",
    });
    await renderRow(createPullRequestDetail());

    await openMenu();

    expect(screen.getByText(/lacks read:org/)).toBeVisible();
  });

  it("keeps the menu closed for a pull request that is no longer open", async () => {
    await renderRow(createPullRequestDetail({ state: "merged" }));

    expect(screen.getByRole("button", { name: "Request review" })).toHaveAttribute("aria-disabled", "true");
    expect(reviewerCandidates).not.toHaveBeenCalled();
  });
});
