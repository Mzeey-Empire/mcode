import { createMockThread, createMockWorkspace } from "@mcode/contracts/testing";
import type { DetachedWorktreeTarget, GitRef, GitRefsListParams, GitRefsListResult } from "@mcode/contracts/git";
import type { PullRequestTarget } from "@mcode/contracts/github";
import type { ThreadMovePreflight } from "@mcode/contracts/ws/methods";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockTransport } from "@/__tests__/mocks/transport";

vi.mock("@/transport", async () => ({
  ...(await vi.importActual("@/transport")),
  getTransport: () => mockTransport,
}));

import { invalidateBranchTargets } from "@/features/conversation/composer/execution/targets/useBranchTargets";
import { rememberStartFromOrigin } from "@/lib/start-from-origin-preference";
import { useWorkspaceStore } from "../../state/workspaceStore";
import { MoveThreadDialogHost } from "../MoveThreadDialog";
import { closeMoveThreadDialog, openMoveThreadDialog } from "../move-thread-store";

const GIT = createMockWorkspace({ id: "ws-git", name: "gitty", path: "/work/gitty", is_git_repo: true });
const HIDDEN = createMockWorkspace({ id: "ws-hidden", name: "No project", path: "/home/.mcode/no-project/a", kind: "no_project", is_git_repo: false });
const THREAD = createMockThread({ id: "t-1", title: "SQLite WAL vs rollback journal", workspace_id: HIDDEN.id });
const RETRY_WORKTREE = { path: "/work/gitty-wt/reconnect-retry", folder: "reconnect-retry" };
const REVIEW_WORKTREE = { path: "/work/gitty-wt/review", folder: "review" };

function ref(shortName: string, overrides: Partial<GitRef> = {}): GitRef {
  return {
    kind: "ref", fullName: `refs/heads/${shortName}`, shortName, branchName: shortName, remote: null, twin: null,
    isCurrent: false, isDefault: false, worktree: null, headSha: "a".repeat(40), committedAt: "2026-10-01T12:00:00.000Z",
    ...overrides,
  };
}

function pullRequest(number: number, title: string, headRefName: string): PullRequestTarget {
  return { number, title, headRefName, author: "octo", isCrossRepository: false, url: `https://github.com/acme/app/pull/${number}` };
}

function pageOf<T>(items: readonly T[]) {
  return { ok: true as const, items: [...items], total: items.length, nextCursor: null };
}

const BRANCHES: readonly GitRef[] = [
  ref("main", { isCurrent: true, isDefault: true }),
  ref("feat/reconnect-retry", { worktree: RETRY_WORKTREE }),
  ref("origin/fix/sidebar-fade", { branchName: "fix/sidebar-fade", remote: "origin", fullName: "refs/remotes/origin/fix/sidebar-fade" }),
];
const RETRY_PR = pullRequest(412, "Retry the websocket reconnect with backoff", "feat/reconnect-retry");

function noFiles(): ThreadMovePreflight {
  return { hasFiles: false, otherThreadsInFolder: { count: 0, titles: [] }, deadline: new Date(2026, 11, 3, 12).toISOString() };
}

const option = (name: string | RegExp) => screen.findByRole("option", { name });
/** The project's checked-out branch carries the check that marks what a new worktree starts from. */
const MAIN_ROW = /^(Starts from this branch\s*)?main$/;

describe("MoveThreadDialog worktree sources", () => {
  let worktreeRows: readonly (GitRef | DetachedWorktreeTarget)[] = [];

  function answerRefs(params: GitRefsListParams): GitRefsListResult {
    return pageOf(params.purpose === "existing-worktree" ? worktreeRows : BRANCHES);
  }

  /** Opens the dialog on the git project and steps into its worktrees. */
  async function openWorktrees(): Promise<UserEvent> {
    const user = userEvent.setup();
    render(<MoveThreadDialogHost />);
    act(() => openMoveThreadDialog(THREAD.id, GIT.id));
    await screen.findByRole("dialog", { name: "Move to project" });
    await user.click(await option("Run in a worktree"));
    return user;
  }

  async function openBranches(user: UserEvent): Promise<void> {
    await waitFor(() => expect(screen.getByRole("option", { name: /^New worktree/ })).toHaveTextContent("from main"));
    await user.keyboard("{ArrowRight}");
    await option(MAIN_ROW);
  }

  async function sentTarget(): Promise<unknown> {
    await waitFor(() => expect(mockTransport.moveThreadToProject).toHaveBeenCalledOnce());
    return vi.mocked(mockTransport.moveThreadToProject).mock.calls[0]?.[0].target;
  }

  beforeEach(() => {
    Element.prototype.scrollIntoView = () => {};
    useWorkspaceStore.setState({
      workspaces: [GIT, HIDDEN],
      workspacesLoaded: true,
      threads: [THREAD],
      activeThreadId: THREAD.id,
      activeWorkspaceId: HIDDEN.id,
      pendingNewThread: false,
    });
    worktreeRows = [ref("feat/reconnect-retry", { worktree: RETRY_WORKTREE })];
    invalidateBranchTargets(GIT.id);
    vi.mocked(mockTransport.listRefs).mockReset().mockImplementation(async (params) => answerRefs(params));
    vi.mocked(mockTransport.listPullRequestTargets).mockReset().mockResolvedValue(pageOf([RETRY_PR]));
    vi.mocked(mockTransport.moveThreadToProject).mockReset().mockResolvedValue({ status: "moved", thread: { ...THREAD, workspace_id: GIT.id } });
    vi.mocked(mockTransport.readThreadMovePreflight).mockReset().mockResolvedValue(noFiles());
  });

  afterEach(() => {
    cleanup();
    closeMoveThreadDialog();
    useWorkspaceStore.setState({ workspaces: [], threads: [], activeThreadId: null, activeWorkspaceId: null });
  });

  describe("the hints under the list", () => {
    const hints = () => Array.from(document.querySelector('[data-slot="palette-footer"]')?.children ?? []).map((hint) => hint.textContent);

    it("says Choose on New worktree until its base branch is known, because Enter opens the branch list", async () => {
      let answerBranches: (result: GitRefsListResult) => void = () => {};
      vi.mocked(mockTransport.listRefs).mockImplementation((params) =>
        params.purpose === "existing-worktree" ? Promise.resolve(answerRefs(params)) : new Promise((resolve) => { answerBranches = resolve; }));
      await openWorktrees();
      await option(/^New worktree/);

      expect(hints()).toContain("EnterChoose");
      expect(hints()).toContain("→Branch");

      await act(async () => answerBranches(pageOf(BRANCHES)));

      await waitFor(() => expect(hints()).toContain("EnterMove"));
    });
  });

  it("moves into a new worktree from the branch the user picked", async () => {
    const user = await openWorktrees();
    await openBranches(user);

    await user.click(await option("feat/reconnect-retry"));

    expect(await sentTarget()).toEqual({ kind: "new-worktree", source: { kind: "branch", baseBranch: "feat/reconnect-retry", startFromOrigin: false } });
  });

  it("starts from origin once the row is switched on, without moving yet", async () => {
    const user = await openWorktrees();
    await openBranches(user);
    expect(await option("Start from origin Off")).toBeVisible();

    await user.click(await option("Start from origin Off"));
    expect(await option("Start from origin On")).toBeVisible();
    expect(mockTransport.moveThreadToProject).not.toHaveBeenCalled();

    await user.click(await option(MAIN_ROW));

    expect(await sentTarget()).toEqual({ kind: "new-worktree", source: { kind: "branch", baseBranch: "main", startFromOrigin: true } });
  });

  it("starts from origin when the project's last new worktree thread did", async () => {
    rememberStartFromOrigin(GIT.id, true);
    try {
      const user = await openWorktrees();

      const row = await option(/^New worktree/);
      await waitFor(() => expect(row).toHaveTextContent("from main (remote)"));
      await user.keyboard("{Enter}");

      expect(await sentTarget()).toEqual({ kind: "new-worktree", source: { kind: "branch", baseBranch: "main", startFromOrigin: true } });
    } finally {
      rememberStartFromOrigin(GIT.id, false);
    }
  });

  it("names a remote-only branch without its remote, and always starts from origin", async () => {
    const user = await openWorktrees();
    await openBranches(user);

    await user.click(await option("origin/fix/sidebar-fade"));

    expect(await sentTarget()).toEqual({ kind: "new-worktree", source: { kind: "branch", baseBranch: "fix/sidebar-fade", startFromOrigin: true } });
  });

  it("lists pull requests after the branches, and a pull request pick sends its number and head branch", async () => {
    const user = await openWorktrees();
    await openBranches(user);

    await user.click(await option(/^Retry the websocket reconnect with backoff/));

    expect(await sentTarget()).toEqual({ kind: "new-worktree", source: { kind: "pr", branch: "feat/reconnect-retry", pullRequestNumber: 412 } });
  });

  it("keeps listing branches when the pull request search fails", async () => {
    vi.mocked(mockTransport.listPullRequestTargets).mockReset().mockRejectedValue(new Error("gh is not signed in"));
    const user = await openWorktrees();
    await openBranches(user);

    expect(screen.queryByRole("option", { name: /^Retry the websocket reconnect with backoff/ })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("option", { name: "feat/reconnect-retry" })).toBeVisible();
  });

  it("moves into a worktree the project already has", async () => {
    const user = await openWorktrees();

    await user.click(await option(/^reconnect-retry/));

    expect(await sentTarget()).toEqual({ kind: "existing-worktree", worktreePath: RETRY_WORKTREE.path });
  });

  it("names each existing worktree by its folder with the branch or short commit beside it, and says nothing twice", async () => {
    worktreeRows = [
      ref("feat/reconnect-retry", { worktree: RETRY_WORKTREE }),
      ref("review", { worktree: REVIEW_WORKTREE }),
      { kind: "detached-worktree", worktree: { path: "/work/gitty-wt/scratch", folder: "scratch" }, headShortSha: "abc1234" },
    ];
    await openWorktrees();

    expect(await option("reconnect-retry feat/reconnect-retry")).toBeVisible();
    expect(screen.getByRole("option", { name: "scratch abc1234" })).toBeVisible();
    expect(screen.getByRole("option", { name: "review" })).toBeVisible();
  });

  it("names the step after what it makes: New worktree for a new one, Base branch for a detached one", async () => {
    worktreeRows = [{ kind: "detached-worktree", worktree: REVIEW_WORKTREE, headShortSha: "abc1234" }];
    const user = await openWorktrees();
    await openBranches(user);

    expect(screen.getAllByText("New worktree").length).toBeGreaterThan(0);
    expect(screen.queryByText("Worktree")).toBeNull();

    await user.keyboard("{Escape}");
    await user.click(await option(/^review/));
    await screen.findByLabelText("Search base branches");

    expect(screen.getByText("Base branch")).toBeVisible();
  });

  it("asks for a base branch before a detached worktree's move exists, then sends the one picked", async () => {
    worktreeRows = [{ kind: "detached-worktree", worktree: REVIEW_WORKTREE, headShortSha: "abc1234" }];
    const user = await openWorktrees();

    await user.click(await option(/^review/));

    expect(await screen.findByLabelText("Search base branches")).toBeVisible();
    expect(mockTransport.moveThreadToProject).not.toHaveBeenCalled();
    expect(screen.queryByRole("option", { name: /^Start from origin/ })).toBeNull();
    await user.click(await option("feat/reconnect-retry"));

    expect(await sentTarget()).toEqual({ kind: "existing-worktree", worktreePath: REVIEW_WORKTREE.path, baseBranch: "feat/reconnect-retry" });
  });

  it("pages the project's worktrees with a Show more row, as the branch list does", async () => {
    const SECOND_WORKTREE = { path: "/work/gitty-wt/review", folder: "review" };
    vi.mocked(mockTransport.listRefs).mockImplementation(async (params) => {
      if (params.purpose !== "existing-worktree") return pageOf(BRANCHES);
      return params.cursor === undefined
        ? { ok: true, items: [ref("feat/reconnect-retry", { worktree: RETRY_WORKTREE })], total: 2, nextCursor: "page-2" }
        : { ok: true, items: [ref("review", { worktree: SECOND_WORKTREE })], total: 2, nextCursor: null };
    });
    const user = await openWorktrees();

    const more = await option("Show more Showing 1 of 2");
    expect(screen.queryByRole("option", { name: "review" })).toBeNull();
    await user.click(more);

    expect(await option("review")).toBeVisible();
    expect(screen.queryByRole("option", { name: /^Show more/ })).toBeNull();
  });

  it("lists a worktree made outside Mcode after the step was open once with none", async () => {
    worktreeRows = [];
    const user = await openWorktrees();
    await option(/^New worktree/);
    expect(screen.queryByRole("option", { name: /^reconnect-retry/ })).toBeNull();
    await user.keyboard("{Escape}");
    await option("Run in a worktree");

    worktreeRows = [ref("feat/reconnect-retry", { worktree: RETRY_WORKTREE })];
    await user.click(await option("Run in a worktree"));

    expect(await option(/^reconnect-retry/)).toBeVisible();
  });

  it("holds every row that moves until the folder check ends, and keeps the rows that only open a step", async () => {
    let finish: () => void = () => {};
    vi.mocked(mockTransport.readThreadMovePreflight).mockReturnValue(new Promise((resolve) => { finish = () => resolve(noFiles()); }));
    const user = await openWorktrees();
    const newWorktree = await option(/^New worktree/);
    await waitFor(() => expect(newWorktree).toHaveTextContent("from main"));
    const moveHints = () => Array.from(document.querySelector('[data-slot="palette-footer"]')?.children ?? []).map((hint) => hint.textContent);

    expect(newWorktree).toHaveAttribute("aria-disabled", "true");
    expect(await option(/^reconnect-retry/)).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("status")).toHaveTextContent("Checking folder");
    expect(moveHints()).not.toContain("EnterMove");
    await user.click(await option(/^reconnect-retry/));
    expect(mockTransport.moveThreadToProject).not.toHaveBeenCalled();

    await user.click(within(newWorktree).getByRole("button", { name: "main" }));
    expect(await option(MAIN_ROW)).toHaveAttribute("aria-disabled", "true");
    expect(await option(/^Retry the websocket reconnect with backoff/)).toHaveAttribute("aria-disabled", "true");
    expect(await option("Start from origin Off")).not.toHaveAttribute("aria-disabled", "true");

    await act(async () => finish());

    await waitFor(() => expect(screen.getByRole("option", { name: MAIN_ROW })).not.toHaveAttribute("aria-disabled", "true"));
    expect(screen.queryByText("Checking folder")).toBeNull();
  });

  it("keeps Enter on Start from origin when the folder check ends under it, instead of moving the thread", async () => {
    let finish: () => void = () => {};
    vi.mocked(mockTransport.readThreadMovePreflight).mockReturnValue(new Promise((resolve) => { finish = () => resolve(noFiles()); }));
    const user = await openWorktrees();
    const newWorktree = await option(/^New worktree/);
    await waitFor(() => expect(newWorktree).toHaveTextContent("from main"));
    await user.click(within(newWorktree).getByRole("button", { name: "main" }));
    expect(await option(MAIN_ROW)).toHaveAttribute("aria-disabled", "true");
    expect(await option("Start from origin Off")).toHaveAttribute("aria-selected", "true");

    await act(async () => finish());
    await waitFor(() => expect(screen.getByRole("option", { name: MAIN_ROW })).not.toHaveAttribute("aria-disabled", "true"));
    await user.keyboard("{Enter}");

    expect(await option("Start from origin On")).toHaveAttribute("aria-selected", "true");
    expect(mockTransport.moveThreadToProject).not.toHaveBeenCalled();
  });

  it("keeps the old-folder line beside a worktree list error, because New worktree still moves", async () => {
    vi.mocked(mockTransport.readThreadMovePreflight).mockResolvedValue({ ...noFiles(), hasFiles: true });
    vi.mocked(mockTransport.listRefs).mockImplementation(async (params) =>
      params.purpose === "existing-worktree" ? { ok: false, error: { code: "git_failed", message: "git failed" } } : answerRefs(params));
    await openWorktrees();

    expect(await screen.findByText("Couldn't list this project's worktrees.")).toBeVisible();
    expect(await screen.findByText(/^Old folder deleted after/)).toBeVisible();
    expect(await option(/^New worktree/)).not.toHaveAttribute("aria-disabled", "true");
  });

  it("says when the old folder is deleted on the worktrees and the branch steps, and holds the move for a failed check", async () => {
    vi.mocked(mockTransport.readThreadMovePreflight).mockResolvedValueOnce(null).mockResolvedValue({ ...noFiles(), hasFiles: true });
    const user = await openWorktrees();

    const line = await screen.findByRole("alert");
    expect(line).toHaveTextContent("Couldn't check this thread's folder.");
    await user.keyboard("{Enter}");
    expect(mockTransport.moveThreadToProject).not.toHaveBeenCalled();
    await user.click(within(line).getByRole("button", { name: "Retry" }));

    expect(await screen.findByText(/^Old folder deleted after/)).toBeVisible();
    await openBranches(user);
    expect(await screen.findByText(/^Old folder deleted after/)).toBeVisible();
  });

  it("says the worktrees could not be listed with Retry, and lists them after it", async () => {
    let failing = true;
    vi.mocked(mockTransport.listRefs).mockImplementation(async (params) => {
      if (params.purpose === "existing-worktree" && failing) return { ok: false, error: { code: "git_failed", message: "git failed" } };
      return answerRefs(params);
    });
    const user = await openWorktrees();

    const line = await screen.findByRole("alert");
    expect(line).toHaveTextContent("Couldn't list this project's worktrees.");
    failing = false;
    await user.click(within(line).getByRole("button", { name: "Retry" }));

    expect(await option(/^reconnect-retry/)).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says the branches could not be listed with Retry, and lists them after it", async () => {
    let failing = false;
    vi.mocked(mockTransport.listRefs).mockImplementation(async (params) => {
      if (params.purpose === "new-thread" && params.query === "zzz" && failing) return { ok: false, error: { code: "git_failed", message: "git failed" } };
      return answerRefs(params);
    });
    const user = await openWorktrees();
    await openBranches(user);
    failing = true;

    await user.type(screen.getByLabelText("Search branches and pull requests"), "zzz");

    const line = await screen.findByRole("alert");
    expect(line).toHaveTextContent("Couldn't list this project's branches.");
    failing = false;
    await user.click(within(line).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });

  describe("while a search is still typed", () => {
    const RELEASE = ref("release/1.2");

    beforeEach(() => {
      vi.mocked(mockTransport.listRefs).mockImplementation(async (params) => {
        if (params.purpose === "existing-worktree") {
          return pageOf(params.query === "rev" ? [ref("review", { worktree: REVIEW_WORKTREE })] : [ref("feat/reconnect-retry", { worktree: RETRY_WORKTREE })]);
        }
        return pageOf(params.query === "release" ? [RELEASE] : BRANCHES);
      });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    /** Opens the worktree list, then fakes the debounce's timers: the dialog's own mount timers must run on the real clock. */
    async function openWorktreeSearch(): Promise<HTMLElement> {
      const user = userEvent.setup();
      render(<MoveThreadDialogHost />);
      act(() => openMoveThreadDialog(THREAD.id, GIT.id));
      await user.click(await option("Run in a worktree"));
      await option(/^reconnect-retry/);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      return screen.getByLabelText("Search worktrees");
    }

    /** Opens the branch list, then fakes the debounce's timers: the dialog's own mount timers must run on the real clock. */
    async function openBranchSearch(): Promise<HTMLElement> {
      const user = userEvent.setup();
      render(<MoveThreadDialogHost />);
      act(() => openMoveThreadDialog(THREAD.id, GIT.id));
      await user.click(await option("Run in a worktree"));
      await waitFor(() => expect(screen.getByRole("option", { name: /^New worktree/ })).toHaveTextContent("from main"));
      await user.keyboard("{ArrowRight}");
      await option(MAIN_ROW);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      return screen.getByLabelText("Search branches and pull requests");
    }

    it("moves nowhere on Enter or a click until the rows are the ones the input names", async () => {
      const input = await openBranchSearch();

      fireEvent.change(input, { target: { value: "release" } });
      // The debounce has not fired, so the rows are still the empty search's.
      const stale = screen.getByRole("option", { name: MAIN_ROW });
      fireEvent.keyDown(input, { key: "Enter" });
      fireEvent.click(stale);
      expect(mockTransport.moveThreadToProject).not.toHaveBeenCalled();

      await act(async () => { await vi.advanceTimersByTimeAsync(200); });
      fireEvent.click(screen.getByRole("option", { name: "release/1.2" }));

      vi.useRealTimers();
      expect(await sentTarget()).toEqual({ kind: "new-worktree", source: { kind: "branch", baseBranch: "release/1.2", startFromOrigin: false } });
    });

    it("does the same for the worktree list", async () => {
      const input = await openWorktreeSearch();

      fireEvent.change(input, { target: { value: "rev" } });
      fireEvent.click(screen.getByRole("option", { name: /^reconnect-retry/ }));
      expect(mockTransport.moveThreadToProject).not.toHaveBeenCalled();

      await act(async () => { await vi.advanceTimersByTimeAsync(200); });
      fireEvent.click(screen.getByRole("option", { name: "review" }));

      vi.useRealTimers();
      expect(await sentTarget()).toEqual({ kind: "existing-worktree", worktreePath: REVIEW_WORKTREE.path });
    });
  });
});
