import type { PullRequestCloseResult, PullRequestDetail } from "@mcode/contracts/pull-requests";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  getPullRequestMutationLaneKey,
  usePullRequestMutationStore,
  type PullRequestMutationLane,
} from "@/features/pull-requests/state/pullRequestMutationStore";
import type { PullRequestMutationTransport } from "@/transport/pull-request-mutations";
import type { PullRequestTransport } from "@/transport/pull-requests";
import { PullRequestLifecycleActions } from "../PullRequestLifecycleActions";
import { createMockPullRequestChecks } from "@mcode/contracts/testing";

const detail: PullRequestDetail = {
  identity: {
    provider: "github",
    repositoryNodeId: "R_repo",
    owner: "Mzeey-Empire",
    repository: "mcode",
    number: 42,
  },
  providerNodeId: "PR_42",
  url: "https://github.com/Mzeey-Empire/mcode/pull/42",
  title: "Lifecycle confirmation",
  body: "",
  author: null,
  state: "open",
  readiness: "ready",
  head: {
    owner: "Mzeey-Empire",
    repository: "mcode",
    name: "feature",
    oid: "b".repeat(40),
  },
  base: {
    owner: "Mzeey-Empire",
    repository: "mcode",
    name: "main",
    oid: "a".repeat(40),
  },
  additions: 1,
  deletions: 1,
  changedFiles: 1,
  createdAt: "2026-07-12T01:00:00.000Z",
  updatedAt: "2026-07-12T01:00:00.000Z",
  mergeability: "mergeable",
  mergeMethods: ["squash"],
  defaultMergeMethod: "squash",
  reviewDecision: "approved",
  reviewers: [],
  checks: createMockPullRequestChecks("passing"),
  checkCount: 1,
  commentCount: 0,
  reviewThreadCount: 0,
};

function readTransport(): PullRequestTransport {
  return {
    getCapabilities: vi.fn().mockResolvedValue({ ok: false }),
    list: vi.fn().mockResolvedValue({ ok: false }),
    get: vi.fn().mockResolvedValue({ ok: false }),
    timeline: vi.fn().mockResolvedValue({ ok: false }),
    files: vi.fn().mockResolvedValue({ ok: false }),
    patch: vi.fn().mockResolvedValue({ ok: false }),
    cancel: vi.fn().mockResolvedValue({ ok: true, cancelled: false }),
  };
}

function mutationTransport(
  overrides: Partial<PullRequestMutationTransport> = {},
): PullRequestMutationTransport {
  const unavailable = vi
    .fn()
    .mockResolvedValue({
      ok: false,
      error: { code: "remote_unavailable", message: "offline" },
    });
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
    ...overrides,
  };
}

const capabilities = {
  read: { allowed: true },
  teamRequests: { allowed: true },
  comment: { allowed: true },
  review: { allowed: true },
  readiness: { allowed: true },
  close: { allowed: true },
  merge: { allowed: true },
  reviewWorktree: { allowed: true },
};

async function openCloseDialog(user: ReturnType<typeof userEvent.setup>): Promise<HTMLElement> {
  await user.click(screen.getByRole("button", { name: "Pull request actions" }));
  await user.click(await screen.findByRole("menuitem", { name: "Close pull request" }));
  return screen.findByRole("dialog", { name: "Close pull request" });
}

describe("PullRequestLifecycleActions", () => {
  beforeEach(() => {
    usePullRequestMutationStore.setState({ lanes: {}, commentDrafts: {} });
  });

  it("has no Merge entry, because every merge is confirmed in the merge bar", async () => {
    const user = userEvent.setup();
    render(
      <PullRequestLifecycleActions
        detail={{ ...detail, mergeMethods: ["merge", "squash", "rebase"], viewerCanBypassMergeRequirements: true }}
        capabilities={capabilities}
        mutationTransport={mutationTransport()}
        readTransport={readTransport()}
        onRefresh={vi.fn()}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Pull request actions" }));
    await screen.findByRole("menuitem", { name: "Close pull request" });
    expect(screen.queryByRole("menuitem", { name: /merge/i })).not.toBeInTheDocument();
  });

  it("blocks closing again after dispatch until the close settles", async () => {
    const user = userEvent.setup();
    let resolve!: (result: PullRequestCloseResult) => void;
    const close = vi.fn().mockImplementation(
      () =>
        new Promise<PullRequestCloseResult>((done) => {
          resolve = done;
        }),
    );
    render(
      <PullRequestLifecycleActions
        detail={detail}
        capabilities={capabilities}
        mutationTransport={mutationTransport({ close })}
        readTransport={readTransport()}
        onRefresh={vi.fn()}
      />,
    );

    const dialog = await openCloseDialog(user);
    await user.click(within(dialog).getByRole("button", { name: "Close pull request" }));
    expect(close).toHaveBeenCalledOnce();
    const request = close.mock.calls[0]![0];
    expect(dialog).toHaveAttribute("aria-busy", "true");
    expect(screen.queryByRole("button", { name: "Close" })).not.toBeInTheDocument();

    await act(async () => {
      resolve({ ok: true, effect: "close", idempotencyKey: request.idempotencyKey, state: "closed" });
    });
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("offers readiness through the keyboard-operable actions menu", async () => {
    const user = userEvent.setup();
    const setReadiness = vi.fn().mockImplementation(async (request) => ({
      ok: true,
      effect: "readiness",
      idempotencyKey: request.idempotencyKey,
      readiness: request.readiness,
    }));
    render(
      <PullRequestLifecycleActions
        detail={detail}
        capabilities={capabilities}
        mutationTransport={mutationTransport({ setReadiness })}
        readTransport={readTransport()}
        onRefresh={vi.fn()}
      />,
    );
    const actions = screen.getByRole("button", {
      name: "Pull request actions",
    });
    actions.focus();
    await user.keyboard("{Enter}");
    await user.click(
      await screen.findByRole("menuitem", { name: "Convert to draft" }),
    );
    const dialog = await screen.findByRole("dialog", { name: "Convert to draft" });
    expect(dialog).toHaveTextContent("Mzeey-Empire/mcode #42");
    expect(dialog).toHaveTextContent("Effect: Convert to draft");
    await user.click(
      within(dialog).getByRole("button", { name: "Convert to draft" }),
    );
    expect(setReadiness).toHaveBeenCalledWith(
      expect.objectContaining({
        identity: detail.identity,
        readiness: "draft",
        expected: expect.objectContaining({
          state: "open",
          readiness: "ready",
        }),
      }),
    );
  });

  it("shows repository and effect before the destructive close confirmation", async () => {
    const user = userEvent.setup();
    const close = vi.fn().mockImplementation(async (request) => ({
      ok: true,
      effect: "close",
      idempotencyKey: request.idempotencyKey,
      state: "closed",
    }));
    render(
      <PullRequestLifecycleActions
        detail={detail}
        capabilities={capabilities}
        mutationTransport={mutationTransport({ close })}
        readTransport={readTransport()}
        onRefresh={vi.fn()}
      />,
    );
    const actions = screen.getByRole("button", {
      name: "Pull request actions",
    });
    actions.focus();
    await user.keyboard("{Enter}");
    await user.click(
      await screen.findByRole("menuitem", { name: "Close pull request" }),
    );
    const dialog = await screen.findByRole("dialog", { name: "Close pull request" });
    expect(dialog).toHaveTextContent("Mzeey-Empire/mcode #42");
    expect(dialog).toHaveTextContent("Effect: Close pull request");
    const confirm = within(dialog).getByRole("button", {
      name: "Close pull request",
    });
    await user.click(confirm);
    expect(close).toHaveBeenCalledWith(
      expect.objectContaining({
        identity: detail.identity,
        expected: expect.objectContaining({ headOid: detail.head.oid }),
      }),
    );
  });

  it("blocks a new lifecycle confirmation after failure and keeps same-key Retry", async () => {
    const user = userEvent.setup();
    const close = vi.fn().mockResolvedValue({
      ok: false,
      error: { code: "rate_limited", message: "Slow down" },
    });
    render(
      <PullRequestLifecycleActions
        detail={detail}
        capabilities={capabilities}
        mutationTransport={mutationTransport({ close })}
        readTransport={readTransport()}
        onRefresh={vi.fn()}
      />,
    );
    const dialog = await openCloseDialog(user);
    const confirm = within(dialog).getByRole("button", { name: "Close pull request" });
    await user.click(confirm);

    expect(await within(dialog).findByRole("button", { name: "Retry confirmed effect" })).toBeVisible();
    expect(confirm).toBeDisabled();
    expect(close).toHaveBeenCalledOnce();
  });

  it("blocks lifecycle effects for an unknown comment outcome until refresh succeeds", async () => {
    const user = userEvent.setup();
    const unknownError = {
      code: "conflict" as const,
      conflictReason: "outcome_unknown" as const,
      message: "The remote outcome could not be confirmed.",
    };
    const commentLane: PullRequestMutationLane = {
      effect: "comment",
      status: "error",
      idempotencyKey: "comment-receipt",
      request: null,
      error: unknownError,
      result: { ok: false, error: unknownError },
      draftSnapshotKey: null,
      updatedAt: 1,
    };
    const commentLaneKey = getPullRequestMutationLaneKey(detail.identity, "comment");
    usePullRequestMutationStore.setState({ lanes: { [commentLaneKey]: commentLane } });
    const close = vi.fn().mockImplementation(async (request) => ({
      ok: true,
      effect: "close",
      idempotencyKey: request.idempotencyKey,
      state: "closed",
    }));
    const onRefresh = vi.fn<() => Promise<boolean>>().mockResolvedValue(true);
    render(
      <PullRequestLifecycleActions
        detail={detail}
        capabilities={capabilities}
        mutationTransport={mutationTransport({ close })}
        readTransport={readTransport()}
        onRefresh={onRefresh}
      />,
    );

    const quarantinedDialog = await openCloseDialog(user);
    expect(await within(quarantinedDialog).findByText(/outcome could not be confirmed/i)).toBeVisible();
    expect(within(quarantinedDialog).getByRole("button", { name: "Close pull request" })).toBeDisabled();
    expect(close).not.toHaveBeenCalled();

    await user.click(within(quarantinedDialog).getByRole("button", { name: "Check remote state" }));
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(onRefresh).toHaveBeenCalledOnce();
    expect(usePullRequestMutationStore.getState().lanes[commentLaneKey]).toBeUndefined();

    const dialog = await openCloseDialog(user);
    await user.click(within(dialog).getByRole("button", { name: "Close pull request" }));
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
  });
});
