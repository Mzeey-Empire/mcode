import { createMockThread, createMockWorkspace } from "@mcode/contracts/testing";
import type { GitRef, GitRefsListParams, GitRefsListResult } from "@mcode/contracts/git";
import type { PullRequestTarget } from "@mcode/contracts/github";
import type { ThreadMovePreflight } from "@mcode/contracts/ws/methods";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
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
const PLAIN = createMockWorkspace({ id: "ws-plain", name: "notes", path: "/work/notes", is_git_repo: false });
const HIDDEN = createMockWorkspace({ id: "ws-hidden", name: "No project", path: "/home/.mcode/no-project/a", kind: "no_project", is_git_repo: false });
const THREAD = createMockThread({ id: "t-1", title: "SQLite WAL vs rollback journal", workspace_id: HIDDEN.id });

function ref(shortName: string, overrides: Partial<GitRef> = {}): GitRef {
  return {
    kind: "ref", fullName: `refs/heads/${shortName}`, shortName, branchName: shortName, remote: null, twin: null,
    isCurrent: false, isDefault: false, worktree: null, headSha: "a".repeat(40), committedAt: "2026-10-01T12:00:00.000Z",
    ...overrides,
  };
}

function pullRequest(number: number, title: string, headRefName: string): PullRequestTarget {
  return { number, title, headRefName, author: "octo", isCrossRepository: false, state: "open", url: `https://github.com/acme/app/pull/${number}` };
}

function pageOf<T>(items: readonly T[]) {
  return { ok: true as const, items: [...items], total: items.length, nextCursor: null };
}

const BRANCHES: readonly GitRef[] = [
  ref("main", { isCurrent: true, isDefault: true }),
  ref("feat/reconnect-retry"),
  ref("origin/fix/sidebar-fade", { branchName: "fix/sidebar-fade", remote: "origin", fullName: "refs/remotes/origin/fix/sidebar-fade" }),
];
const RETRY_PR = pullRequest(412, "Retry the websocket reconnect with backoff", "feat/reconnect-retry");

function noFiles(): ThreadMovePreflight {
  return { hasFiles: false, otherThreadsInFolder: { count: 0, titles: [] }, deadline: new Date(2026, 11, 3, 12).toISOString() };
}

const moveButton = () => screen.findByRole("button", { name: "Move" });
const workspaceTrigger = () => screen.getByTestId("workspace-target-trigger");
const baseTrigger = () => screen.findByTestId("move-base-branch-trigger");

describe("MoveThreadDialog confirm step", () => {
  function answerRefs(_params: GitRefsListParams): GitRefsListResult {
    return pageOf(BRANCHES);
  }

  /** Opens the dialog on the project, as a drop does. */
  async function openConfirm(project = GIT): Promise<UserEvent> {
    const user = userEvent.setup();
    render(<MoveThreadDialogHost />);
    act(() => openMoveThreadDialog(THREAD.id, project.id));
    await screen.findByRole("heading", { name: `Move to ${project.name}` });
    return user;
  }

  /** Switches the workspace to New worktree and waits for the base the move would start from. */
  async function chooseNewWorktree(user: UserEvent): Promise<void> {
    await user.click(workspaceTrigger());
    await user.click(await screen.findByRole("menuitemradio", { name: /New worktree/ }));
    await waitFor(async () => expect(await baseTrigger()).toHaveTextContent("From main"));
  }

  async function openBasePicker(user: UserEvent): Promise<void> {
    await user.click(await baseTrigger());
    await screen.findByRole("combobox", { name: "Search branches" });
  }

  async function sentTarget(): Promise<unknown> {
    await waitFor(() => expect(mockTransport.moveThreadToProject).toHaveBeenCalledOnce());
    return vi.mocked(mockTransport.moveThreadToProject).mock.calls[0]?.[0].target;
  }

  beforeEach(() => {
    Element.prototype.scrollIntoView = () => {};
    useWorkspaceStore.setState({
      workspaces: [GIT, PLAIN, HIDDEN],
      workspacesLoaded: true,
      threads: [THREAD],
      activeThreadId: THREAD.id,
      activeWorkspaceId: HIDDEN.id,
      pendingNewThread: false,
    });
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

  describe("Local and New worktree", () => {
    it("names the branch the project is on as plain text, and Move sends a local move", async () => {
      const user = await openConfirm();

      expect(await screen.findByText("On main")).toBeVisible();
      expect(screen.queryByTestId("move-base-branch-trigger")).toBeNull();
      expect(workspaceTrigger()).toHaveTextContent("Local");
      await user.click(await moveButton());

      expect(await sentTarget()).toEqual({ kind: "local" });
    });

    it("offers New worktree and Local, and no existing worktree", async () => {
      const user = await openConfirm();

      await user.click(workspaceTrigger());

      const rows = await screen.findAllByRole("menuitemradio");
      expect(rows.map((row) => row.textContent)).toEqual(["New worktree", "Localgitty"]);
      expect(screen.getByRole("menuitemradio", { name: /Local/ })).toHaveAttribute("aria-checked", "true");
    });

    describe("the Workspace menu and the Move button", () => {
      const MENU = '[data-slot="dropdown-menu-content"]';
      const rect = (left: number, top: number, size: number) => ({ left, top, right: left + size, bottom: top + size, width: size, height: size, x: left, y: top, toJSON: () => ({}) }) as DOMRect;

      /** Lays the open menu over x 0 to 100 and Move at `moveLeft`, since jsdom does no layout. */
      function placeMenuAndMove(moveLeft: number) {
        vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
          return this.matches(MENU) ? rect(0, 0, 100) : rect(moveLeft, 0, 40);
        });
      }

      afterEach(() => vi.restoreAllMocks());

      it("fades Move out when the menu is over it", async () => {
        placeMenuAndMove(50);
        const user = await openConfirm();
        const move = await moveButton();

        await user.click(workspaceTrigger());

        await waitFor(() => expect(move).toHaveStyle({ opacity: "0" }));
      });

      it("leaves Move alone when the menu clears it", async () => {
        placeMenuAndMove(200);
        const user = await openConfirm();
        const move = await moveButton();

        await user.click(workspaceTrigger());
        await screen.findAllByRole("menuitemradio");
        await act(async () => {
          await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        });

        expect(move).not.toHaveStyle({ opacity: "0" });
      });
    });

    it("sends a new worktree from the default branch once New worktree is chosen, and moves nothing before Move", async () => {
      const user = await openConfirm();

      await chooseNewWorktree(user);
      expect(mockTransport.moveThreadToProject).not.toHaveBeenCalled();
      expect(await moveButton()).toHaveFocus();
      await user.keyboard("{Enter}");

      expect(await sentTarget()).toEqual({ kind: "new-worktree", source: { kind: "branch", baseBranch: "main", startFromOrigin: false } });
    });

    it("shows a project that is not a git repo as a static Local with Not a git repo, and moves it locally", async () => {
      const user = await openConfirm(PLAIN);

      expect(workspaceTrigger()).toHaveTextContent("Local");
      expect(workspaceTrigger().tagName).toBe("SPAN");
      expect(screen.getByText("Not a git repo")).toBeVisible();
      expect(screen.queryByTestId("move-base-branch-trigger")).toBeNull();
      await user.click(await moveButton());

      expect(await sentTarget()).toEqual({ kind: "local" });
    });

    it("keeps the choice when the user goes back to the list and returns to the same project", async () => {
      const user = await openConfirm();
      await chooseNewWorktree(user);

      await user.keyboard("{Escape}");
      await user.click(await screen.findByRole("option", { name: "gitty" }));

      expect(await baseTrigger()).toHaveTextContent("From main");
    });
  });

  describe("the base branch", () => {
    it("shows a branch picked in the popover on the trigger, moves nothing, and sends it when Move is pressed", async () => {
      const user = await openConfirm();
      await chooseNewWorktree(user);
      await openBasePicker(user);

      await user.click(await screen.findByRole("option", { name: /^feat\/reconnect-retry/ }));

      await waitFor(async () => expect(await baseTrigger()).toHaveTextContent("From feat/reconnect-retry"));
      expect(screen.queryByRole("combobox", { name: "Search branches" })).toBeNull();
      expect(mockTransport.moveThreadToProject).not.toHaveBeenCalled();
      expect(await moveButton()).toHaveFocus();
      await user.keyboard("{Enter}");

      expect(await sentTarget()).toEqual({ kind: "new-worktree", source: { kind: "branch", baseBranch: "feat/reconnect-retry", startFromOrigin: false } });
    });

    it("picks the highlighted branch on Enter in the picker and does not move the thread", async () => {
      const user = await openConfirm();
      await chooseNewWorktree(user);
      await openBasePicker(user);
      await screen.findByRole("option", { name: /^feat\/reconnect-retry/ });

      await user.keyboard("{ArrowDown}{Enter}");

      await waitFor(async () => expect(await baseTrigger()).not.toHaveTextContent("From main"));
      expect(mockTransport.moveThreadToProject).not.toHaveBeenCalled();
    });

    it("shows a pull request as From PR #412, and Move sends its number and head branch", async () => {
      const user = await openConfirm();
      await chooseNewWorktree(user);
      await openBasePicker(user);

      await user.click(await screen.findByRole("radio", { name: "Pull requests" }));
      await user.click(await screen.findByRole("option", { name: /^Retry the websocket reconnect with backoff/ }));

      await waitFor(async () => expect(await baseTrigger()).toHaveTextContent("From PR #412"));
      await user.click(await moveButton());

      expect(await sentTarget()).toEqual({ kind: "new-worktree", source: { kind: "pr", branch: "feat/reconnect-retry", pullRequestNumber: 412 } });
    });

    it("starts from origin once the switch at the picker's foot is on, and says so on the trigger", async () => {
      const user = await openConfirm();
      await chooseNewWorktree(user);
      await openBasePicker(user);

      await user.click(await screen.findByRole("switch", { name: "Start from origin" }));
      await user.click(await screen.findByRole("option", { name: /^main/ }));

      await waitFor(async () => expect(await baseTrigger()).toHaveTextContent("From origin/main"));
      await user.click(await moveButton());

      expect(await sentTarget()).toEqual({ kind: "new-worktree", source: { kind: "branch", baseBranch: "main", startFromOrigin: true } });
    });

    it("starts from origin when the project's last new worktree thread did", async () => {
      rememberStartFromOrigin(GIT.id, true);
      try {
        const user = await openConfirm();
        await user.click(workspaceTrigger());
        await user.click(await screen.findByRole("menuitemradio", { name: /New worktree/ }));

        await waitFor(async () => expect(await baseTrigger()).toHaveTextContent("From origin/main"));
        await user.keyboard("{Enter}");

        expect(await sentTarget()).toEqual({ kind: "new-worktree", source: { kind: "branch", baseBranch: "main", startFromOrigin: true } });
      } finally {
        rememberStartFromOrigin(GIT.id, false);
      }
    });

    it("names a remote-only branch with its remote, sends it without, and always starts from origin", async () => {
      const user = await openConfirm();
      await chooseNewWorktree(user);
      await openBasePicker(user);

      await user.click(await screen.findByRole("option", { name: /^origin\/fix\/sidebar-fade/ }));
      await waitFor(async () => expect(await baseTrigger()).toHaveTextContent("From origin/fix/sidebar-fade"));
      await user.click(await baseTrigger());
      expect(await screen.findByRole("switch", { name: "Start from origin" })).toHaveAttribute("aria-disabled", "true");
      await user.keyboard("{Escape}");
      await user.click(await moveButton());

      expect(await sentTarget()).toEqual({ kind: "new-worktree", source: { kind: "branch", baseBranch: "fix/sidebar-fade", startFromOrigin: true } });
    });

    it("keeps listing branches when the pull request search fails", async () => {
      vi.mocked(mockTransport.listPullRequestTargets).mockReset().mockRejectedValue(new Error("gh is not signed in"));
      const user = await openConfirm();
      await chooseNewWorktree(user);
      await openBasePicker(user);

      await user.type(screen.getByRole("combobox", { name: "Search branches" }), "feat");

      expect(await screen.findByRole("option", { name: /^feat\/reconnect-retry/ })).toBeVisible();
      expect(screen.queryByRole("alert")).toBeNull();
    });

    it("says the branches could not be listed with Retry, and lists them after it", async () => {
      let failing = false;
      vi.mocked(mockTransport.listRefs).mockImplementation(async (params) => {
        if (params.query === "zzz" && failing) return { ok: false, error: { code: "git_failed", message: "git failed" } };
        return answerRefs(params);
      });
      const user = await openConfirm();
      await chooseNewWorktree(user);
      await openBasePicker(user);
      failing = true;

      await user.type(screen.getByRole("combobox", { name: "Search branches" }), "zzz");

      const line = await screen.findByRole("alert");
      expect(line).toHaveTextContent("Couldn't list branches");
      failing = false;
      await user.click(within(line).getByRole("button", { name: "Retry" }));
      await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    });
  });

  describe("focus and Esc", () => {
    it("puts focus on Move when the step opens", async () => {
      await openConfirm();

      expect(await moveButton()).toHaveFocus();
    });

    it("closes an open popover on Esc, returns focus to its trigger, and stays on the step", async () => {
      const user = await openConfirm();
      await chooseNewWorktree(user);
      await openBasePicker(user);

      await user.keyboard("{Escape}");

      await waitFor(() => expect(screen.queryByRole("combobox", { name: "Search branches" })).toBeNull());
      expect(await baseTrigger()).toHaveFocus();
      expect(screen.getByRole("heading", { name: "Move to gitty" })).toBeVisible();

      await user.keyboard("{Escape}");

      expect(await screen.findByRole("option", { name: "gitty" })).toBeVisible();
    });

    it("closes the workspace menu on Esc, returns focus to its trigger, and stays on the step", async () => {
      const user = await openConfirm();
      await user.click(workspaceTrigger());
      await screen.findByRole("menu");

      await user.keyboard("{Escape}");

      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
      expect(workspaceTrigger()).toHaveFocus();
      expect(screen.getByRole("heading", { name: "Move to gitty" })).toBeVisible();
    });

    it("moves with Ctrl+Enter from a control on the step", async () => {
      const user = await openConfirm();
      await screen.findByText("On main");
      await user.tab({ shift: true });
      await user.tab({ shift: true });
      expect(screen.getByRole("button", { name: /^gitty, back to the project list/ })).toHaveFocus();

      await user.keyboard("{Control>}{Enter}{/Control}");

      expect(await sentTarget()).toEqual({ kind: "local" });
    });
  });

  describe("the folder check", () => {
    it("dims the workspace trigger, hides the base, and holds Move until the check ends", async () => {
      let finish: () => void = () => {};
      vi.mocked(mockTransport.readThreadMovePreflight).mockReturnValue(new Promise((resolve) => { finish = () => resolve(noFiles()); }));
      const user = await openConfirm();
      const move = await moveButton();

      expect(workspaceTrigger()).toBeDisabled();
      expect(screen.getByRole("status")).toHaveTextContent("Checking folder");
      expect(screen.queryByText("On main")).toBeNull();
      expect(move).toHaveAttribute("aria-disabled", "true");
      await user.click(move);
      expect(mockTransport.moveThreadToProject).not.toHaveBeenCalled();

      await act(async () => finish());

      await waitFor(() => expect(workspaceTrigger()).toBeEnabled());
      expect(await screen.findByText("On main")).toBeVisible();
      expect(move).not.toHaveAttribute("aria-disabled", "true");
    });
  });

  describe("a move that fails", () => {
    it("lets go of the failure when the workspace changes, because the failure belonged to what was tried", async () => {
      vi.mocked(mockTransport.moveThreadToProject).mockResolvedValueOnce({ status: "failed", cause: "other", error: "write failed" });
      const user = await openConfirm();
      await user.click(await moveButton());
      expect(await screen.findByRole("alert")).toHaveTextContent("The thread hasn't moved. Check Details, then try again.");
      expect(await screen.findByRole("button", { name: "Try again" })).toHaveFocus();

      await user.click(workspaceTrigger());
      await user.click(await screen.findByRole("menuitemradio", { name: /New worktree/ }));

      await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
      expect(await moveButton()).toBeVisible();
      expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    });

    it("offers Pick branch for a new worktree that failed without a reason, and a branch picked there clears the failure", async () => {
      vi.mocked(mockTransport.moveThreadToProject).mockResolvedValueOnce({ status: "failed", cause: "other", error: "git worktree add failed" });
      const user = await openConfirm();
      await chooseNewWorktree(user);
      await user.click(await moveButton());
      expect(await screen.findByRole("alert")).toHaveTextContent("Check Details, then try again or pick another branch.");
      // Pick branch is the quiet way past the failure; Try again stays the one action.
      expect(screen.getByRole("button", { name: "Try again" })).toBeVisible();

      await user.click(screen.getByRole("button", { name: "Pick branch" }));
      await user.click(await screen.findByRole("option", { name: /^feat\/reconnect-retry/ }));

      await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
      expect(screen.queryByRole("button", { name: "Pick branch" })).toBeNull();
      expect(await moveButton()).toBeVisible();
      expect(await baseTrigger()).toHaveTextContent("From feat/reconnect-retry");
    });

    it("does not offer Pick branch for a local move that failed", async () => {
      vi.mocked(mockTransport.moveThreadToProject).mockResolvedValueOnce({ status: "failed", cause: "other", error: "write failed" });
      const user = await openConfirm();
      await user.click(await moveButton());

      expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't move the thread.");
      expect(screen.queryByRole("button", { name: "Pick branch" })).toBeNull();
    });
  });
});
