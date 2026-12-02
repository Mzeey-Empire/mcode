import type { PullRequestCapabilities, PullRequestDetail } from "@mcode/contracts/pull-requests";
import { createMockPullRequestChecks, createMockPullRequestStackMembership } from "@mcode/contracts/testing";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockTransport } from "@/__tests__/mocks/transport";
import { usePullRequestMutationStore } from "@/features/pull-requests/state/pullRequestMutationStore";
import type { PullRequestMutationTransport } from "@/transport/pull-request-mutations";
import type { PullRequestTransport } from "@/transport/pull-requests";
import { FIXTURE_IDENTITY, createDetailGetResult, createPullRequestDetail, createPullRequestMergeState } from "../../__tests__/fixtures";
import { MERGE_ARM_MS, MERGE_DOUBLE_CLICK_MS } from "../../hooks/useMergeArming";
import { usePullRequestStackStore } from "../../stacks/pullRequestStackStore";
import { STALE_ACTION_REASON } from "../PullRequestLifecycleActions";
import { PullRequestMergeBar } from "../PullRequestMergeBar";

vi.mock("@/transport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/transport")>()),
  getTransport: () => mockTransport,
}));

const allowed = { allowed: true } as const;
const capabilities: PullRequestCapabilities = {
  read: allowed,
  teamRequests: allowed,
  comment: allowed,
  review: allowed,
  readiness: allowed,
  close: allowed,
  merge: allowed,
  reviewWorktree: allowed,
};

type MergeState = NonNullable<PullRequestDetail["mergeState"]>;

function barDetail(
  mergeState: Partial<MergeState> = {},
  overrides: Partial<PullRequestDetail> = {},
): PullRequestDetail {
  return createPullRequestDetail({
    mergeMethods: ["merge", "squash", "rebase"],
    mergeState: createPullRequestMergeState(mergeState),
    ...overrides,
  });
}

const blockedByRunning = (mergeState: Partial<MergeState> = {}, overrides: Partial<PullRequestDetail> = {}) =>
  barDetail({ status: "blocked", ...mergeState }, {
    checks: createMockPullRequestChecks("pending", { running: 2, passing: 2 }),
    ...overrides,
  });

const blockedByFailure = (mergeState: Partial<MergeState> = {}, overrides: Partial<PullRequestDetail> = {}) =>
  barDetail({ status: "blocked", ...mergeState }, {
    checks: createMockPullRequestChecks("failing", { failing: 1, passing: 3 }),
    ...overrides,
  });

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

function mutations(overrides: Partial<PullRequestMutationTransport> = {}) {
  const unavailable = vi.fn().mockResolvedValue({
    ok: false,
    error: { code: "remote_unavailable", message: "offline" },
  });
  const transport: PullRequestMutationTransport = {
    postComment: unavailable,
    submitReview: unavailable,
    setReadiness: unavailable,
    close: unavailable,
    reopen: unavailable,
    setThreadResolved: unavailable,
    replyToThread: unavailable,
    merge: vi.fn().mockImplementation(async (request) => ({
      ok: true,
      effect: "merge",
      idempotencyKey: request.idempotencyKey,
      state: "merged",
      mergeCommit: null,
    })),
    mergeStack: vi.fn().mockImplementation(async (request) => ({
      ok: true,
      effect: "mergeStack",
      idempotencyKey: request.idempotencyKey,
      outcome: "merged",
      members: request.members,
    })),
    enableAutoMerge: vi.fn().mockImplementation(async (request) => ({
      ok: true,
      effect: "enableAutoMerge",
      idempotencyKey: request.idempotencyKey,
      method: request.method,
    })),
    disableAutoMerge: vi.fn().mockImplementation(async (request) => ({
      ok: true,
      effect: "disableAutoMerge",
      idempotencyKey: request.idempotencyKey,
    })),
    requestReview: unavailable,
    removeReviewRequest: unavailable,
    addLabel: unavailable,
    removeLabel: unavailable,
    ...overrides,
  };
  return transport;
}

interface BarOptions {
  stale?: boolean;
  threadId?: string | null;
  readTransport?: PullRequestTransport;
  capabilities?: PullRequestCapabilities;
  onRefresh?: () => Promise<boolean>;
}

function bar(detail: PullRequestDetail, transport: PullRequestMutationTransport, options: BarOptions = {}) {
  return (
    <PullRequestMergeBar
      detail={detail}
      identityKey="merge-bar-test"
      threadId={options.threadId ?? null}
      capabilities={options.capabilities ?? capabilities}
      stale={options.stale ?? false}
      isNarrow={false}
      mutationTransport={transport}
      transport={options.readTransport ?? readTransport()}
      onRefresh={options.onRefresh ?? (() => Promise.resolve(true))}
    />
  );
}

/** Moves the clock past the double-click guard without touching the timers the menus rely on. */
function pastDoubleClickGuard(): void {
  act(() => {
    vi.advanceTimersByTime(MERGE_DOUBLE_CLICK_MS + 1);
  });
}

const button = (name: string | RegExp) => screen.getByRole("button", { name });
const noButton = (name: string | RegExp) => expect(screen.queryByRole("button", { name })).not.toBeInTheDocument();

describe("PullRequestMergeBar", () => {
  beforeEach(() => {
    usePullRequestMutationStore.setState({ lanes: {}, commentDrafts: {} });
    vi.useFakeTimers({ toFake: ["Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  describe("two-click merge", () => {
    it("arms on the first click and merges once on the second", async () => {
      const user = userEvent.setup({ delay: null });
      const transport = mutations();
      render(bar(barDetail(), transport));

      await user.click(button("Squash and merge"));
      expect(transport.merge).not.toHaveBeenCalled();
      expect(screen.getByText("Press again to merge")).toBeInTheDocument();

      pastDoubleClickGuard();
      await user.click(button("Confirm squash and merge"));
      expect(transport.merge).toHaveBeenCalledOnce();
      const request = vi.mocked(transport.merge).mock.calls[0]![0];
      expect(request).toMatchObject({ method: "squash", expected: { headOid: "a".repeat(40) } });
      expect(request.bypassRequirements).toBeUndefined();
    });

    it("arms without merging on a double-click", async () => {
      const user = userEvent.setup({ delay: null });
      const transport = mutations();
      render(bar(barDetail(), transport));

      await user.dblClick(button("Squash and merge"));
      expect(transport.merge).not.toHaveBeenCalled();
      expect(button("Confirm squash and merge")).toBeInTheDocument();
    });

    it("merges on Enter then Enter and keeps focus on the button", async () => {
      const user = userEvent.setup({ delay: null });
      const transport = mutations();
      render(bar(barDetail(), transport));

      button("Squash and merge").focus();
      await user.keyboard("{Enter}");
      expect(button("Confirm squash and merge")).toHaveFocus();
      pastDoubleClickGuard();
      await user.keyboard("{Enter}");
      expect(transport.merge).toHaveBeenCalledOnce();
    });

    it("reverts on Escape without closing the pane", async () => {
      const user = userEvent.setup({ delay: null });
      const transport = mutations();
      const onKeyDown = vi.fn();
      render(<div onKeyDown={(event) => onKeyDown(event.defaultPrevented)}>{bar(barDetail(), transport)}</div>);

      await user.click(button("Squash and merge"));
      await user.keyboard("{Escape}");
      expect(button("Squash and merge")).toBeInTheDocument();
      expect(screen.queryByText("Press again to merge")).not.toBeInTheDocument();
      expect(onKeyDown).toHaveBeenLastCalledWith(true);

      pastDoubleClickGuard();
      await user.click(button("Squash and merge"));
      expect(transport.merge).not.toHaveBeenCalled();
    });

    it("disables the method menu while armed and enables it again once reverted", async () => {
      const user = userEvent.setup({ delay: null });
      render(bar(barDetail(), mutations()));

      expect(button("Merge options")).toBeEnabled();
      await user.click(button("Squash and merge"));
      expect(button("Merge options")).toBeDisabled();
      await user.keyboard("{Escape}");
      expect(button("Merge options")).toBeEnabled();
    });

    it("reverts when the method changes", async () => {
      const user = userEvent.setup({ delay: null });
      const transport = mutations();
      const view = render(bar(barDetail(), transport));

      await user.click(button("Squash and merge"));

      view.rerender(bar(barDetail({}, { mergeMethods: ["merge", "rebase"], defaultMergeMethod: "rebase" }), transport));
      expect(button("Rebase and merge")).toBeInTheDocument();
      noButton(/Confirm/);
    });

    it("stays reverted when the method changes and then changes back inside the four seconds", async () => {
      const user = userEvent.setup({ delay: null });
      const transport = mutations();
      const view = render(bar(barDetail(), transport));

      await user.click(button("Squash and merge"));
      view.rerender(bar(barDetail({}, { mergeMethods: ["merge", "rebase"], defaultMergeMethod: "rebase" }), transport));
      view.rerender(bar(barDetail(), transport));

      expect(button("Squash and merge")).toBeInTheDocument();
      noButton(/Confirm/);
      pastDoubleClickGuard();
      await user.click(button("Squash and merge"));
      expect(transport.merge).not.toHaveBeenCalled();
      expect(button("Confirm squash and merge")).toBeInTheDocument();
    });

    it("sends the bypass merge only after the second click on the outline anyway button", async () => {
      const user = userEvent.setup({ delay: null });
      const transport = mutations();
      render(bar(blockedByFailure({}, { viewerCanBypassMergeRequirements: true }), transport));

      const anyway = button("Squash and merge anyway");
      expect(anyway).toHaveAttribute("data-variant", "outline");
      await user.click(anyway);
      expect(transport.merge).not.toHaveBeenCalled();
      expect(button("Confirm squash and merge anyway")).toBeInTheDocument();

      pastDoubleClickGuard();
      await user.click(button("Confirm squash and merge anyway"));
      expect(transport.merge).toHaveBeenCalledOnce();
      expect(vi.mocked(transport.merge).mock.calls[0]![0]).toMatchObject({ bypassRequirements: true });
    });

    it("draws the normal merge as the primary fill, unlike the bypass", () => {
      render(bar(barDetail(), mutations()));
      expect(button("Squash and merge")).toHaveAttribute("data-variant", "default");
    });
  });

  describe("auto-merge", () => {
    it("schedules on the first click with the chosen method and needs no confirmation", async () => {
      const user = userEvent.setup({ delay: null });
      const transport = mutations();
      render(bar(blockedByRunning(), transport));

      expect(screen.getByText("2 checks running")).toBeInTheDocument();
      await user.click(button("Merge when ready"));
      expect(transport.enableAutoMerge).toHaveBeenCalledOnce();
      expect(vi.mocked(transport.enableAutoMerge).mock.calls[0]![0]).toMatchObject({ method: "squash" });
      expect(transport.merge).not.toHaveBeenCalled();
    });

    it("schedules with the method picked from the menu, and the scheduled bar uses its verb", async () => {
      const user = userEvent.setup({ delay: null });
      const transport = mutations();
      const view = render(bar(blockedByRunning(), transport));

      await user.click(button("Merge options"));
      await user.click(await screen.findByRole("menuitemradio", { name: /Rebase/ }));
      await user.click(button("Merge when ready"));
      expect(vi.mocked(transport.enableAutoMerge).mock.calls[0]![0]).toMatchObject({ method: "rebase" });

      view.rerender(bar(blockedByRunning({ autoMerge: { method: "rebase" } }), transport));
      expect(screen.getByText("Auto-merge is on")).toBeInTheDocument();
      expect(screen.getByText("Rebases when checks pass")).toBeInTheDocument();
    });

    it("cancels a scheduled auto-merge from the bar", async () => {
      const user = userEvent.setup({ delay: null });
      const transport = mutations();
      render(bar(blockedByRunning({ autoMerge: { method: "squash" } }), transport));

      expect(screen.getByText("Squashes when checks pass")).toBeInTheDocument();
      await user.click(button("Cancel"));
      expect(transport.disableAutoMerge).toHaveBeenCalledOnce();
      expect(transport.merge).not.toHaveBeenCalled();
    });

    it("offers no Merge when ready without permission to enable auto-merge", () => {
      render(bar(blockedByRunning({ viewerCanEnableAutoMerge: false }), mutations()));
      noButton("Merge when ready");
      expect(screen.queryByRole("button", { name: /Merge/ })).not.toBeInTheDocument();
    });
  });

  describe("Merge now, without waiting", () => {
    it("is absent from the menu for a viewer who cannot bypass", async () => {
      const user = userEvent.setup({ delay: null });
      render(bar(blockedByRunning(), mutations()));

      await user.click(button("Merge options"));
      await screen.findByRole("menuitemradio", { name: /Squash/ });
      expect(screen.queryByRole("menuitem", { name: /Merge now/ })).not.toBeInTheDocument();
    });

    it("arms the bar's own button from the menu, then merges past the wait on the second click", async () => {
      const user = userEvent.setup({ delay: null });
      const transport = mutations();
      render(bar(blockedByRunning({}, { viewerCanBypassMergeRequirements: true }), transport));

      await user.click(button("Merge options"));
      await user.click(await screen.findByRole("menuitem", { name: /Merge now, without waiting/ }));
      expect(transport.merge).not.toHaveBeenCalled();
      expect(transport.enableAutoMerge).not.toHaveBeenCalled();
      const confirm = button("Confirm merge now");
      expect(confirm).toHaveFocus();

      pastDoubleClickGuard();
      await user.click(confirm);
      expect(transport.merge).toHaveBeenCalledOnce();
      expect(vi.mocked(transport.merge).mock.calls[0]![0]).toMatchObject({ bypassRequirements: true });
    });

    it.each([
      ["auto-merge is off in the repository", { autoMergeAllowed: false }, "Auto-merge is off in this repository"],
      ["the viewer cannot enable auto-merge", { viewerCanEnableAutoMerge: false }, "2 checks running"],
    ])("is the outline split button for a bypass viewer when %s", async (_name, mergeState, text) => {
      const user = userEvent.setup({ delay: null });
      const transport = mutations();
      render(bar(blockedByRunning(mergeState, { viewerCanBypassMergeRequirements: true }), transport));

      expect(screen.getByText(text)).toBeInTheDocument();
      const mergeNow = button("Merge now, without waiting");
      expect(mergeNow).toHaveAttribute("data-variant", "outline");
      expect(button("Merge options")).toBeEnabled();
      await user.click(mergeNow);
      expect(transport.merge).not.toHaveBeenCalled();
      pastDoubleClickGuard();
      await user.click(button("Confirm merge now"));
      expect(transport.merge).toHaveBeenCalledOnce();
      expect(vi.mocked(transport.merge).mock.calls[0]![0]).toMatchObject({ bypassRequirements: true });
    });

    it("offers a bypass viewer the outline anyway button, and anyone else nothing, when auto-merge is off and a check failed", () => {
      const view = render(bar(blockedByFailure({ autoMergeAllowed: false }, { viewerCanBypassMergeRequirements: true }), mutations()));
      expect(button("Squash and merge anyway")).toHaveAttribute("data-variant", "outline");
      expect(button("Merge options")).toBeEnabled();

      view.rerender(bar(blockedByFailure({ autoMergeAllowed: false }, { viewerCanBypassMergeRequirements: false }), mutations()));
      expect(screen.queryByRole("button")).not.toBeInTheDocument();
    });

    it("offers a viewer who cannot bypass nothing when auto-merge is off", () => {
      render(bar(blockedByRunning({ autoMergeAllowed: false }), mutations()));
      expect(screen.getByText("Auto-merge is off in this repository")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /Merge/ })).not.toBeInTheDocument();
    });
  });

  describe("which rows offer an action", () => {
    it("offers a read-only viewer no merge action on a ready pull request", () => {
      render(bar(barDetail({ viewerCanMerge: false }), mutations()));
      expect(screen.getByText("Ready to merge")).toBeInTheDocument();
      expect(screen.queryByRole("button")).not.toBeInTheDocument();
    });

    it("offers a read-only viewer no Merge when ready or Merge now while checks run", () => {
      render(bar(blockedByRunning({ viewerCanMerge: false }, { viewerCanBypassMergeRequirements: true }), mutations()));
      expect(screen.getByText("2 checks running")).toBeInTheDocument();
      expect(screen.queryByRole("button")).not.toBeInTheDocument();
    });

    it("words the button with the allowed method when squash is disabled", async () => {
      const user = userEvent.setup({ delay: null });
      render(bar(barDetail({}, { mergeMethods: ["merge", "rebase"], defaultMergeMethod: "rebase" }), mutations()));

      expect(button("Rebase and merge")).toBeInTheDocument();
      await user.click(button("Merge options"));
      await screen.findByRole("menuitemradio", { name: /Rebase/ });
      expect(screen.queryByRole("menuitemradio", { name: /Squash/ })).not.toBeInTheDocument();
    });

    it("shows no merge action when GitHub reports the branch is behind", () => {
      render(bar(barDetail({ status: "behind" }), mutations()));
      expect(screen.getByText("Behind the base branch")).toBeInTheDocument();
      expect(screen.queryByRole("button")).not.toBeInTheDocument();
    });

    it("shows the conflict and no merge action when GitHub reports a conflict", () => {
      render(bar(barDetail({ status: "dirty" }), mutations()));
      expect(screen.getByText("Conflicts with the base branch")).toBeInTheDocument();
      expect(screen.queryByRole("button")).not.toBeInTheDocument();
    });

    it("keeps the normal merge while an optional check runs and says so on the left", () => {
      render(bar(barDetail({ status: "unstable" }, { checks: createMockPullRequestChecks("pending", { running: 1, passing: 3 }) }), mutations()));
      expect(button("Squash and merge")).toBeEnabled();
      expect(screen.getByText(/1 check running/)).toBeInTheDocument();
    });

    it("shows no merge action on a ready pull request whose base requires a merge queue", () => {
      render(bar(barDetail({ queueRequired: true }), mutations()));
      expect(screen.getByText("Ready to merge")).toBeInTheDocument();
      expect(screen.queryByRole("button")).not.toBeInTheDocument();
    });

    it("shows no merge action on a queue-required base, even for a bypass viewer", () => {
      render(bar(blockedByFailure({ queueRequired: true }, { viewerCanBypassMergeRequirements: true }), mutations()));
      expect(screen.getByText("1 check failed")).toBeInTheDocument();
      expect(screen.queryByRole("button")).not.toBeInTheDocument();
    });

    it("offers Ready for review on a draft", async () => {
      const user = userEvent.setup({ delay: null });
      const setReadiness = vi.fn().mockResolvedValue({ ok: true, effect: "readiness", idempotencyKey: "k", readiness: "ready" });
      render(bar(barDetail({}, { readiness: "draft" }), mutations({ setReadiness })));

      expect(screen.getByText("Draft")).toBeInTheDocument();
      await user.click(button("Ready for review"));
      expect(setReadiness).toHaveBeenCalledWith(expect.objectContaining({ readiness: "ready" }));
    });

    it("has no bar for a merged pull request", () => {
      render(bar(barDetail({}, { state: "merged" }), mutations()));
      expect(screen.queryByRole("group", { name: "Merge" })).not.toBeInTheDocument();
    });
  });

  describe("menu", () => {
    it("lists the three methods with their descriptions and changes the action with the choice", async () => {
      const user = userEvent.setup({ delay: null });
      render(bar(barDetail(), mutations()));

      await user.click(button("Merge options"));
      const menu = await screen.findByRole("menu");
      expect(within(menu).getByText("One commit on the base branch")).toBeInTheDocument();
      expect(within(menu).getByText("Keep every commit")).toBeInTheDocument();
      expect(within(menu).getByText("Replay commits onto the base branch")).toBeInTheDocument();
      expect(within(menu).getByRole("menuitemradio", { name: /Squash/ })).toHaveAttribute("aria-checked", "true");

      await user.click(within(menu).getByRole("menuitemradio", { name: /Rebase/ }));
      expect(button("Rebase and merge")).toBeInTheDocument();
    });
  });

  describe("failure and stale", () => {
    it("shows why a merge whose head changed was refused, and holds the bar until Refresh", async () => {
      const user = userEvent.setup({ delay: null });
      const merge = vi.fn().mockResolvedValue({
        ok: false,
        error: { code: "conflict", conflictReason: "head_changed", message: "The head moved." },
      });
      const onRefresh = vi.fn().mockResolvedValue(true);
      render(bar(barDetail(), mutations({ merge }), { onRefresh }));

      await user.click(button("Squash and merge"));
      pastDoubleClickGuard();
      await user.click(button("Confirm squash and merge"));
      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent("The pull request head changed. Refresh before acting on the new commit.");
      expect(button("Squash and merge")).toBeDisabled();

      await user.click(within(alert).getByRole("button", { name: "Refresh" }));
      expect(onRefresh).toHaveBeenCalledOnce();
      await vi.waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
      expect(button("Squash and merge")).toBeEnabled();
    });

    it("disables both halves and merges nothing while the view is stale, saying why", async () => {
      const user = userEvent.setup({ delay: null });
      const transport = mutations();
      render(bar(blockedByFailure({}, { viewerCanBypassMergeRequirements: true }), transport, { stale: true }));

      const main = button("Squash and merge");
      expect(main).toBeDisabled();
      expect(button("Merge options")).toBeDisabled();
      await user.click(main);
      expect(transport.merge).not.toHaveBeenCalled();
      expect(main).toHaveAccessibleDescription(STALE_ACTION_REASON);
    });

    it("shows spinner text with the base and number while the merge runs", async () => {
      const user = userEvent.setup({ delay: null });
      const merge = vi.fn().mockReturnValue(new Promise(() => undefined));
      render(bar(barDetail(), mutations({ merge })));

      await user.click(button("Squash and merge"));
      pastDoubleClickGuard();
      await user.click(button("Confirm squash and merge"));
      expect(screen.getByText("Merging into main")).toBeInTheDocument();
      expect(screen.getByText("#42")).toBeInTheDocument();
      expect(screen.getByRole("status").querySelector('[data-slot="spinner"]')).not.toBeNull();
      expect(screen.queryByRole("button")).not.toBeInTheDocument();
    });
  });
});

describe("PullRequestMergeBar timing", () => {
  beforeEach(() => {
    usePullRequestMutationStore.setState({ lanes: {}, commentDrafts: {} });
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("reverts after four seconds, and a click after that arms again instead of merging", () => {
    const transport = mutations();
    render(bar(barDetail(), transport));

    fireEvent.click(button("Squash and merge"));
    expect(button("Confirm squash and merge")).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(MERGE_ARM_MS - 1);
    });
    expect(button("Confirm squash and merge")).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(button("Squash and merge")).toBeInTheDocument();

    fireEvent.click(button("Squash and merge"));
    expect(transport.merge).not.toHaveBeenCalled();
    expect(button("Confirm squash and merge")).toBeInTheDocument();
  });
});

describe("PullRequestMergeBar in a stack", () => {
  const readStacks = vi.mocked(mockTransport.readPullRequestStacks);
  const THREAD_ID = "thread-1";

  const stackedDetail = (number: number, overrides: Partial<PullRequestDetail> = {}) =>
    barDetail({}, { identity: { ...FIXTURE_IDENTITY, number }, ...overrides });

  function githubStacks(...numbers: number[]): void {
    readStacks.mockResolvedValue({
      ok: true,
      stacks: [{ owner: "Mzeey-Empire", repository: "mcode", stack: createMockPullRequestStackMembership(numbers) }],
    });
  }

  /** A read transport that answers the top pull request's detail with its own head, as the whole-stack merge confirms it. */
  function readerOf(head = "c".repeat(40)): PullRequestTransport {
    return {
      ...readTransport(),
      get: vi.fn().mockImplementation(async ({ identity }) =>
        createDetailGetResult(createPullRequestDetail({
          identity,
          providerNodeId: `node-${identity.number}`,
          head: { owner: "contributor", repository: "mcode", name: "feature/top", oid: head },
        })),
      ),
    };
  }

  beforeEach(() => {
    usePullRequestMutationStore.setState({ lanes: {}, commentDrafts: {} });
    usePullRequestStackStore.setState({ byThread: {}, asked: {} });
    vi.clearAllMocks();
    readStacks.mockResolvedValue({ ok: true, stacks: [] });
    vi.useFakeTimers({ toFake: ["Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("offers this pull request or the whole stack, and names the pull requests each takes", async () => {
    const user = userEvent.setup({ delay: null });
    githubStacks(412, 415, 417);
    render(bar(stackedDetail(415), mutations(), { threadId: THREAD_ID }));

    expect(await screen.findByText("Stack of 2 ready")).toBeInTheDocument();
    expect(screen.getByText("#412, then #415 · all or nothing")).toBeInTheDocument();
    await user.click(button("Merge options"));
    const menu = await screen.findByRole("menu");
    const own = within(menu).getByRole("menuitemradio", { name: /This pull request/ });
    expect(own).toHaveAttribute("aria-checked", "true");
    expect(own).toHaveTextContent("#412, then #415 · all or nothing");
    expect(within(menu).getByRole("menuitemradio", { name: /The whole stack/ })).toHaveTextContent(
      "#412, then #415, then #417 · all or nothing",
    );
  });

  it("merges the whole stack from a lower pull request on the top one's snapshot, after two clicks", async () => {
    const user = userEvent.setup({ delay: null });
    githubStacks(412, 415, 417);
    const transport = mutations();
    render(bar(stackedDetail(412), transport, { threadId: THREAD_ID, readTransport: readerOf() }));

    await screen.findByText("Ready to merge");
    await user.click(button("Merge options"));
    await user.click(await screen.findByRole("menuitemradio", { name: /The whole stack/ }));
    expect(await screen.findByText("Stack of 3 ready")).toBeInTheDocument();
    await waitFor(() => expect(button("Squash and merge stack")).toBeEnabled());

    await user.click(button("Squash and merge stack"));
    expect(transport.mergeStack).not.toHaveBeenCalled();
    pastDoubleClickGuard();
    await user.click(button("Confirm squash and merge stack"));

    expect(transport.merge).not.toHaveBeenCalled();
    expect(transport.mergeStack).toHaveBeenCalledOnce();
    expect(vi.mocked(transport.mergeStack).mock.calls[0]![0]).toMatchObject({
      identity: { number: 417 },
      members: [412, 415, 417],
      method: "squash",
      threadId: THREAD_ID,
      expected: { providerNodeId: "node-417", headOid: "c".repeat(40) },
    });
  });

  it("waits for the top pull request to be read before the whole stack can merge", async () => {
    const user = userEvent.setup({ delay: null });
    githubStacks(412, 415, 417);
    let finish!: (result: Awaited<ReturnType<PullRequestTransport["get"]>>) => void;
    const reader: PullRequestTransport = {
      ...readTransport(),
      get: vi.fn().mockImplementation(() => new Promise((resolve) => { finish = resolve; })),
    };
    render(bar(stackedDetail(412), mutations(), { threadId: THREAD_ID, readTransport: reader }));

    await screen.findByText("Ready to merge");
    await user.click(button("Merge options"));
    await user.click(await screen.findByRole("menuitemradio", { name: /The whole stack/ }));
    const main = await screen.findByRole("button", { name: "Squash and merge stack" });
    expect(main).toBeDisabled();
    expect(main).toHaveAccessibleDescription("Reading #417, the top of the stack.");

    await act(async () => {
      finish(createDetailGetResult(createPullRequestDetail({ identity: { ...FIXTURE_IDENTITY, number: 417 } })));
    });
    expect(button("Squash and merge stack")).toBeEnabled();
  });

  it("names the pull request that blocked the stack and says none of it merged", async () => {
    const user = userEvent.setup({ delay: null });
    githubStacks(412, 415);
    const mergeStack = vi.fn().mockResolvedValue({
      ok: false,
      error: { code: "conflict", conflictReason: "merge_blocked", message: "blocked" },
      blockingNumber: 412,
    });
    render(bar(stackedDetail(415), mutations({ mergeStack }), { threadId: THREAD_ID }));

    await user.click(await screen.findByRole("button", { name: "Squash and merge stack" }));
    pastDoubleClickGuard();
    await user.click(button("Confirm squash and merge stack"));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "#412 blocked the stack. None of its pull requests merged. GitHub currently blocks this merge.",
    );
  });

  it("shows the stack merging on the pull request on screen while the merge runs", async () => {
    const user = userEvent.setup({ delay: null });
    githubStacks(412, 415);
    let settle!: (result: unknown) => void;
    const mergeStack = vi.fn().mockReturnValue(new Promise((resolve) => { settle = resolve; }));
    render(bar(stackedDetail(415), mutations({ mergeStack }), { threadId: THREAD_ID }));

    await user.click(await screen.findByRole("button", { name: "Squash and merge stack" }));
    pastDoubleClickGuard();
    await user.click(button("Confirm squash and merge stack"));

    expect(screen.getByText("Merging stack")).toBeInTheDocument();
    expect(screen.getByText("#412, then #415")).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    // The lane stays in flight for the rest of the file unless it settles, which would swallow the next merge.
    await act(async () => {
      settle({ ok: false, error: { code: "remote_unavailable", message: "offline" } });
    });
  });

  it("says so when GitHub's merge queue took the stack", async () => {
    const user = userEvent.setup({ delay: null });
    githubStacks(412, 415);
    const mergeStack = vi.fn().mockImplementation(async (request) => ({
      ok: true, effect: "mergeStack", idempotencyKey: request.idempotencyKey, outcome: "enqueued", members: request.members,
    }));
    render(bar(stackedDetail(415), mutations({ mergeStack }), { threadId: THREAD_ID }));

    await user.click(await screen.findByRole("button", { name: "Squash and merge stack" }));
    pastDoubleClickGuard();
    await user.click(button("Confirm squash and merge stack"));

    expect(await screen.findByText("In the merge queue")).toBeInTheDocument();
  });

  it("offers no merge anyway for a stacked pull request, even to a viewer who can bypass", async () => {
    githubStacks(412, 415);
    render(bar(
      blockedByFailure({}, { identity: { ...FIXTURE_IDENTITY, number: 415 }, viewerCanBypassMergeRequirements: true }),
      mutations(),
      { threadId: THREAD_ID },
    ));

    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(/^Blocked by/));
    noButton(/anyway/);
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });
});
