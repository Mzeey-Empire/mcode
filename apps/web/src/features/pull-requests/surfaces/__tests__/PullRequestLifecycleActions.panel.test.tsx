import type { PullRequestCapabilities, PullRequestDetail } from "@mcode/contracts/pull-requests";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usePullRequestDetailStore } from "@/features/pull-requests/state/pullRequestDetailStore";
import { usePullRequestMutationStore } from "@/features/pull-requests/state/pullRequestMutationStore";
import type { PullRequestMutationTransport } from "@/transport/pull-request-mutations";
import type { PullRequestTransport } from "@/transport/pull-requests";
import { createPullRequestDetail } from "../../__tests__/fixtures";
import {
  PullRequestLifecycleActions,
  STALE_ACTION_REASON,
  type PullRequestLifecycleActionsProps,
} from "../PullRequestLifecycleActions";

const THREAD_ID = "thread-1";

const allowed: PullRequestCapabilities = {
  read: { allowed: true },
  teamRequests: { allowed: true },
  comment: { allowed: true },
  review: { allowed: true },
  readiness: { allowed: true },
  close: { allowed: true },
  merge: { allowed: true },
  reviewWorktree: { allowed: true },
};

const unavailable = () =>
  vi.fn().mockResolvedValue({ ok: false, error: { code: "remote_unavailable", message: "offline" } });

function mutationTransport(overrides: Partial<PullRequestMutationTransport> = {}): PullRequestMutationTransport {
  return {
    postComment: unavailable(),
    submitReview: unavailable(),
    setReadiness: unavailable(),
    close: unavailable(),
    reopen: unavailable(),
    setThreadResolved: unavailable(),
    replyToThread: unavailable(),
    merge: unavailable(),
    enableAutoMerge: unavailable(),
    disableAutoMerge: unavailable(),
    requestReview: unavailable(),
    removeReviewRequest: unavailable(),
    addLabel: unavailable(),
    removeLabel: unavailable(),
    mergeStack: unavailable(),
    ...overrides,
  };
}

function readTransport(): PullRequestTransport {
  return {
    getCapabilities: vi.fn().mockResolvedValue({ ok: false }),
    list: vi.fn().mockResolvedValue({ ok: false }),
    get: vi.fn().mockResolvedValue({ ok: false, error: { code: "remote_unavailable", message: "Not under test" } }),
    timeline: vi.fn().mockResolvedValue({ ok: false }),
    files: vi.fn().mockResolvedValue({ ok: false }),
    patch: vi.fn().mockResolvedValue({ ok: false }),
    cancel: vi.fn().mockResolvedValue({ ok: true, cancelled: false }),
  };
}

function renderActions(detail: PullRequestDetail, props: Partial<PullRequestLifecycleActionsProps> = {}) {
  const element = (next: Partial<PullRequestLifecycleActionsProps>) => (
    <PullRequestLifecycleActions
      detail={detail}
      capabilities={allowed}
      mutationTransport={mutationTransport()}
      readTransport={readTransport()}
      onRefresh={vi.fn()}
      {...props}
      {...next}
    />
  );
  const view = render(element({}));
  return { ...view, rerenderWith: (next: Partial<PullRequestLifecycleActionsProps>) => view.rerender(element(next)) };
}

async function openMenu(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  await user.click(screen.getByRole("button", { name: "Pull request actions" }));
  await screen.findByRole("menu");
}

function menuLabels(): string[] {
  return screen.getAllByRole("menuitem").map((item) => item.textContent ?? "");
}

describe("PullRequestLifecycleActions in the right panel", () => {
  beforeEach(() => {
    usePullRequestMutationStore.setState({ lanes: {}, commentDrafts: {} });
    usePullRequestDetailStore.setState({ entries: {}, surfaces: {} });
  });

  afterEach(() => {
    cleanup();
  });

  it("groups link actions, the open pull request's lifecycle actions, then Refresh", async () => {
    const user = userEvent.setup();
    renderActions(createPullRequestDetail(), { placement: "panel", threadId: THREAD_ID, onOpenInPullRequests: vi.fn() });
    await openMenu(user);

    expect(menuLabels()).toEqual([
      "Copy link",
      "Open in Pull requests",
      "Open in in-app Browser",
      "Convert to draft",
      "Close pull request",
      "Refresh",
    ]);
  });

  it("offers Ready for review instead of Convert to draft on a draft pull request", async () => {
    const user = userEvent.setup();
    renderActions(createPullRequestDetail({ readiness: "draft" }), { placement: "panel", threadId: THREAD_ID });
    await openMenu(user);

    expect(screen.getByRole("menuitem", { name: "Ready for review" })).toBeVisible();
    expect(screen.queryByRole("menuitem", { name: "Convert to draft" })).not.toBeInTheDocument();
  });

  it("offers only Reopen, besides the link actions and Refresh, on a closed pull request", async () => {
    const user = userEvent.setup();
    renderActions(createPullRequestDetail({ state: "closed", closedAt: "2026-07-11T11:54:00.000Z" }), {
      placement: "panel",
      threadId: THREAD_ID,
    });
    await openMenu(user);

    expect(menuLabels()).toEqual(["Copy link", "Open in in-app Browser", "Reopen", "Refresh"]);
  });

  it("offers no lifecycle action on a merged pull request", async () => {
    const user = userEvent.setup();
    renderActions(
      createPullRequestDetail({ state: "merged", mergedAt: "2026-07-11T11:54:00.000Z", closedAt: "2026-07-11T11:54:00.000Z" }),
      { placement: "panel", threadId: THREAD_ID },
    );
    await openMenu(user);

    expect(menuLabels()).toEqual(["Copy link", "Open in in-app Browser", "Refresh"]);
  });

  it("leaves out Open in Pull requests and the in-app Browser on the Pull requests screen", async () => {
    const user = userEvent.setup();
    renderActions(createPullRequestDetail(), { placement: "screen", onOpenInPullRequests: vi.fn() });
    await openMenu(user);

    expect(screen.queryByRole("menuitem", { name: "Open in Pull requests" })).not.toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Open in in-app Browser" })).not.toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Copy link" })).toBeVisible();
  });

  it("opens the pull request on the screen from the panel's menu", async () => {
    const user = userEvent.setup();
    const onOpenInPullRequests = vi.fn();
    renderActions(createPullRequestDetail(), { placement: "panel", threadId: THREAD_ID, onOpenInPullRequests });
    await openMenu(user);

    await user.click(screen.getByRole("menuitem", { name: "Open in Pull requests" }));

    expect(onOpenInPullRequests).toHaveBeenCalledOnce();
  });

  function rereadsShownDetail(read: PullRequestTransport) {
    return vi.mocked(read.get).mock.calls.some(([request]) => request.resource === "detail");
  }

  it("converts to draft through the readiness transport and reads the shown detail again", async () => {
    const user = userEvent.setup();
    const detail = createPullRequestDetail();
    const setReadiness = vi.fn().mockImplementation(async (request) => ({
      ok: true,
      effect: "readiness",
      idempotencyKey: request.idempotencyKey,
      readiness: request.readiness,
    }));
    const read = readTransport();
    usePullRequestDetailStore.getState().open(`thread:${THREAD_ID}`, detail.identity);
    renderActions(detail, {
      placement: "panel",
      threadId: THREAD_ID,
      mutationTransport: mutationTransport({ setReadiness }),
      readTransport: read,
    });
    await openMenu(user);
    await user.click(screen.getByRole("menuitem", { name: "Convert to draft" }));
    const dialog = await screen.findByRole("dialog", { name: "Convert to draft" });

    await user.click(within(dialog).getByRole("button", { name: "Convert to draft" }));

    expect(setReadiness).toHaveBeenCalledWith(expect.objectContaining({ identity: detail.identity, readiness: "draft" }));
    await vi.waitFor(() => expect(rereadsShownDetail(read)).toBe(true));
  });

  it("reopens a closed pull request through the reopen transport and reads the shown detail again", async () => {
    const user = userEvent.setup();
    const detail = createPullRequestDetail({ state: "closed", closedAt: "2026-07-11T11:54:00.000Z" });
    const reopen = vi.fn().mockImplementation(async (request) => ({
      ok: true,
      effect: "reopen",
      idempotencyKey: request.idempotencyKey,
      state: "open",
    }));
    const read = readTransport();
    usePullRequestDetailStore.getState().open(`thread:${THREAD_ID}`, detail.identity);
    renderActions(detail, {
      placement: "panel",
      threadId: THREAD_ID,
      mutationTransport: mutationTransport({ reopen }),
      readTransport: read,
    });
    await openMenu(user);
    await user.click(screen.getByRole("menuitem", { name: "Reopen" }));
    const dialog = await screen.findByRole("dialog", { name: "Reopen pull request" });

    await user.click(within(dialog).getByRole("button", { name: "Reopen pull request" }));

    expect(reopen).toHaveBeenCalledOnce();
    expect(reopen).toHaveBeenCalledWith(
      expect.objectContaining({
        identity: detail.identity,
        threadId: THREAD_ID,
        expected: expect.objectContaining({ state: "closed", headOid: detail.head.oid }),
      }),
    );
    await vi.waitFor(() => expect(rereadsShownDetail(read)).toBe(true));
  });

  it("keeps the dialog open with the reason and reads nothing again when Reopen fails", async () => {
    const user = userEvent.setup();
    const reopen = vi.fn().mockResolvedValue({
      ok: false,
      error: { code: "remote_unavailable", message: "GitHub refused the reopen." },
    });
    const detail = createPullRequestDetail({ state: "closed", closedAt: "2026-07-11T11:54:00.000Z" });
    const read = readTransport();
    usePullRequestDetailStore.getState().open(`thread:${THREAD_ID}`, detail.identity);
    renderActions(detail, {
      placement: "panel",
      threadId: THREAD_ID,
      mutationTransport: mutationTransport({ reopen }),
      readTransport: read,
    });
    await openMenu(user);
    await user.click(screen.getByRole("menuitem", { name: "Reopen" }));
    const dialog = await screen.findByRole("dialog", { name: "Reopen pull request" });

    await user.click(within(dialog).getByRole("button", { name: "Reopen pull request" }));

    expect(await within(dialog).findByText(/GitHub refused the reopen/)).toBeVisible();
    expect(rereadsShownDetail(read)).toBe(false);
  });
});

describe("PullRequestLifecycleActions while the view is stale", () => {
  beforeEach(() => {
    usePullRequestMutationStore.setState({ lanes: {}, commentDrafts: {} });
  });

  afterEach(() => {
    cleanup();
  });

  it("disables Convert to draft and Close with the reason, and a click or Enter opens nothing", async () => {
    const user = userEvent.setup();
    renderActions(createPullRequestDetail(), { placement: "panel", threadId: THREAD_ID, stale: true });
    await openMenu(user);

    for (const name of ["Convert to draft", "Close pull request"]) {
      const item = screen.getByRole("menuitem", { name });
      expect(item).toHaveAttribute("aria-disabled", "true");
      expect(item).toHaveAccessibleDescription(STALE_ACTION_REASON);
    }
    expect(STALE_ACTION_REASON).toBe("Retry to load the current state before merging");

    await user.click(screen.getByRole("menuitem", { name: "Close pull request" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    act(() => screen.getByRole("menuitem", { name: "Convert to draft" }).focus());
    await user.keyboard("{Enter}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("disables Reopen on a closed pull request while stale", async () => {
    const user = userEvent.setup();
    renderActions(createPullRequestDetail({ state: "closed", closedAt: "2026-07-11T11:54:00.000Z" }), {
      placement: "panel",
      threadId: THREAD_ID,
      stale: true,
    });
    await openMenu(user);

    const item = screen.getByRole("menuitem", { name: "Reopen" });
    expect(item).toHaveAttribute("aria-disabled", "true");
    expect(item).toHaveAccessibleDescription(STALE_ACTION_REASON);
  });

  it("keeps Refresh and the link actions usable while stale", async () => {
    const user = userEvent.setup();
    const onRefresh = vi.fn().mockResolvedValue(true);
    renderActions(createPullRequestDetail(), { placement: "panel", threadId: THREAD_ID, stale: true, onRefresh });
    await openMenu(user);

    expect(screen.getByRole("menuitem", { name: "Copy link" })).not.toHaveAttribute("aria-disabled", "true");
    await user.click(screen.getByRole("menuitem", { name: "Refresh" }));
    expect(onRefresh).toHaveBeenCalledOnce();
  });

  it("enables the entries again once a Retry lands, and then closes at the refreshed head", async () => {
    const user = userEvent.setup();
    const close = vi.fn().mockImplementation(async (request) => ({
      ok: true,
      effect: "close",
      idempotencyKey: request.idempotencyKey,
      state: "closed",
    }));
    const staleDetail = createPullRequestDetail();
    const refreshedHead = "f".repeat(40);
    const refreshed = createPullRequestDetail({ head: { ...staleDetail.head, oid: refreshedHead } });
    const view = renderActions(staleDetail, {
      placement: "panel",
      threadId: THREAD_ID,
      stale: true,
      mutationTransport: mutationTransport({ close }),
    });

    await act(async () => view.rerenderWith({ detail: refreshed, stale: false, mutationTransport: mutationTransport({ close }) }));
    await openMenu(user);
    await user.click(await screen.findByRole("menuitem", { name: "Close pull request" }));
    const dialog = await screen.findByRole("dialog", { name: "Close pull request" });
    await user.click(within(dialog).getByRole("button", { name: "Close pull request" }));

    expect(close).toHaveBeenCalledWith(expect.objectContaining({ expected: expect.objectContaining({ headOid: refreshedHead }) }));
  });
});
