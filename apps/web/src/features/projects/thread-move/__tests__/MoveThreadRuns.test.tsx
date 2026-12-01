import { createMockThread, createMockWorkspace } from "@mcode/contracts/testing";
import type { GitRef } from "@mcode/contracts/git";
import type { ThreadMovePreflight, ThreadMoveResult } from "@mcode/contracts/ws/methods";
import type { WorkspaceMoveFrame, WorkspaceMoveResult } from "@mcode/contracts/ws/workspace-move";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockTransport } from "@/__tests__/mocks/transport";

vi.mock("@/transport", async () => ({
  ...(await vi.importActual("@/transport")),
  getTransport: () => mockTransport,
}));

import { useThreadStore } from "@/stores/threadStore";
import { pushEmitter } from "@/transport/ws-transport";
import { useSidebarUiStore } from "../../sidebar/sidebar-ui-store";
import { useWorkspaceStore } from "../../state/workspaceStore";
import { MoveThreadDialogHost } from "../MoveThreadDialog";
import { closeMoveThreadDialog, openMoveThreadDialog } from "../move-thread-store";

const ALPHA = createMockWorkspace({ id: "ws-alpha", name: "alpha", path: "/work/alpha", is_git_repo: false });
const GIT = createMockWorkspace({ id: "ws-git", name: "gitty", path: "/work/gitty", is_git_repo: true });
const HIDDEN = createMockWorkspace({ id: "ws-hidden", name: "No project", path: "/home/.mcode/no-project/a", kind: "no_project", is_git_repo: false });
const THREAD = createMockThread({ id: "t-1", title: "SQLite WAL vs rollback journal", workspace_id: HIDDEN.id });
const SHARER = createMockThread({ id: "t-2", title: "Branch: WAL checkpoint tuning", workspace_id: HIDDEN.id });
const OPERATION = "op-1";
const SUGGESTED_NAME = "sqlite-wal-vs-rollback";
const MB = 1024 * 1024;

function preflight(defaultLocation: string, sharers: readonly string[] = []): ThreadMovePreflight {
  return {
    hasFiles: true,
    otherThreadsInFolder: { count: sharers.length, titles: [...sharers] },
    deadline: new Date(2026, 11, 3, 12).toISOString(),
    suggestedName: SUGGESTED_NAME,
    defaultLocation,
  };
}

function ref(shortName: string, overrides: Partial<GitRef> = {}): GitRef {
  return {
    kind: "ref", fullName: `refs/heads/${shortName}`, shortName, branchName: shortName, remote: null, twin: null,
    isCurrent: false, isDefault: false, worktree: null, headSha: "a".repeat(40), committedAt: "2026-10-01T12:00:00.000Z",
    ...overrides,
  };
}

const MAIN = ref("main", { isCurrent: true, isDefault: true });
const FEATURE = ref("feature/palette");
const CHECKED_OUT = ref("fix/journal", { worktree: { path: "/work/gitty-journal", folder: "gitty-journal" } });

function copyingFrame(revision: number, copiedMb: number, totalMb = 48): WorkspaceMoveFrame {
  return { operationId: OPERATION, revision, phase: "copying", copiedBytes: copiedMb * MB, totalBytes: totalMb * MB };
}

function endFrame(revision: number, result: WorkspaceMoveResult): WorkspaceMoveFrame {
  return { operationId: OPERATION, revision, phase: "done", copiedBytes: null, totalBytes: null, result };
}

function push(frame: WorkspaceMoveFrame): void {
  act(() => pushEmitter.emit("workspace.move.progress", frame));
}

function seed(): void {
  useWorkspaceStore.setState({
    workspaces: [ALPHA, GIT, HIDDEN],
    workspacesLoaded: true,
    threads: [THREAD, SHARER],
    activeThreadId: THREAD.id,
    activeWorkspaceId: HIDDEN.id,
    pendingNewThread: false,
  });
}

const option = (name: string | RegExp) => screen.findByRole("option", { name });

async function openDialog(droppedOn: string | null): Promise<UserEvent> {
  const user = userEvent.setup();
  render(<MoveThreadDialogHost />);
  act(() => openMoveThreadDialog(THREAD.id, droppedOn));
  await screen.findByRole("dialog", { name: "Move to project" });
  return user;
}

async function startNewProjectMove(user: UserEvent): Promise<void> {
  vi.mocked(mockTransport.createProjectFromFolder).mockResolvedValueOnce({ operationId: OPERATION });
  await user.click(await option(/^Create /));
  await waitFor(() => expect(mockTransport.readWorkspaceMoveStatus).toHaveBeenCalledWith({ operationId: OPERATION }));
}

describe("MoveThreadDialog while a move runs and after it ends", () => {
  beforeEach(() => {
    Element.prototype.scrollIntoView = () => {};
    seed();
    vi.mocked(mockTransport.moveThreadToProject).mockReset().mockResolvedValue({ status: "moved", thread: { ...THREAD, workspace_id: ALPHA.id } });
    vi.mocked(mockTransport.readThreadMovePreflight).mockReset().mockResolvedValue(preflight("D:\\src"));
    vi.mocked(mockTransport.createProjectFromFolder).mockReset();
    vi.mocked(mockTransport.readWorkspaceMoveStatus).mockReset().mockResolvedValue(null);
    vi.mocked(mockTransport.listRefs).mockReset().mockResolvedValue({ ok: true, items: [MAIN, FEATURE, CHECKED_OUT], total: 3, nextCursor: null });
    useThreadStore.setState({ runningThreadIds: new Set() });
    useSidebarUiStore.setState({ expandedProjects: new Set() });
  });

  afterEach(() => {
    cleanup();
    closeMoveThreadDialog();
    useThreadStore.setState({ runningThreadIds: new Set() });
    useWorkspaceStore.setState({ workspaces: [], threads: [], activeThreadId: null, activeWorkspaceId: null });
  });

  describe("an existing project", () => {
    it("replaces the rows with a status and ignores Esc and the keys until the move ends", async () => {
      let finish: (result: ThreadMoveResult) => void = () => {};
      vi.mocked(mockTransport.moveThreadToProject).mockReturnValue(new Promise((resolve) => { finish = resolve; }));
      const user = await openDialog(ALPHA.id);

      await user.click(await option("Move to alpha"));

      expect(await screen.findByRole("status")).toHaveTextContent("Moving thread");
      expect(screen.queryByRole("option")).toBeNull();
      expect(screen.queryByRole("button", { name: "Back" })).toBeNull();
      expect(screen.getByLabelText("Where should the thread run")).toHaveAttribute("readonly");
      await user.keyboard("{Escape}{Backspace}{Enter}");
      expect(await screen.findByRole("dialog", { name: "Move to project" })).toBeVisible();
      expect(mockTransport.moveThreadToProject).toHaveBeenCalledTimes(1);

      await act(async () => finish({ status: "moved", thread: { ...THREAD, workspace_id: ALPHA.id } }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    });

    it("leaves only closing when the server could not confirm the move, and sends no second request", async () => {
      vi.mocked(mockTransport.moveThreadToProject).mockResolvedValue({ status: "unconfirmed", error: "database is locked" });
      const user = await openDialog(ALPHA.id);

      await user.click(await option("Move to alpha"));

      expect(await screen.findByRole("alert")).toHaveTextContent("Mcode could not confirm the move.");
      expect(screen.getByText("Check the sidebar to see where the thread is.")).toBeVisible();
      expect(screen.queryByRole("option")).toBeNull();
      expect(screen.getByRole("combobox")).toHaveAttribute("readonly");
      await user.keyboard("{Enter}");
      expect(mockTransport.moveThreadToProject).toHaveBeenCalledTimes(1);

      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    });

    it("lets the user try again when the request got no reply", async () => {
      vi.mocked(mockTransport.moveThreadToProject).mockRejectedValueOnce(new Error("socket closed"));
      const user = await openDialog(ALPHA.id);

      await user.click(await option("Move to alpha"));

      expect(await screen.findByRole("alert")).toHaveTextContent("Mcode could not confirm the move.");
      // The row can move again, so what happens to the old folder must still be on screen.
      expect(screen.getByText(/^Old folder deleted after/)).toBeVisible();
      await user.click(await option("Move to alpha"));
      await waitFor(() => expect(mockTransport.moveThreadToProject).toHaveBeenCalledTimes(2));
    });

    it("moves into a repository's own checkout, naming its branch on the row", async () => {
      const user = await openDialog(GIT.id);

      const row = await option(/^Move to gitty/);
      await waitFor(() => expect(row).toHaveTextContent("Local, on main"));
      await user.click(row);

      await waitFor(() => expect(mockTransport.moveThreadToProject).toHaveBeenCalledExactlyOnceWith({ threadId: THREAD.id, workspaceId: GIT.id, target: { kind: "local" } }));
    });

    it("hints the right arrow on the worktree row, which opens the worktrees", async () => {
      const user = await openDialog(GIT.id);
      const footer = () => Array.from(document.querySelector('[data-slot="palette-footer"]')?.children ?? []).map((hint) => hint.textContent);
      await option("Run in a worktree");
      // The keyboard starts on the move row once the folder check ends, not on the row it passed through meanwhile.
      await waitFor(() => expect(footer()).toContain("EnterMove"));
      expect(footer()).not.toContain("→Worktrees");

      await user.keyboard("{ArrowDown}");
      expect(footer()).toContain("→Worktrees");

      await user.keyboard("{ArrowRight}");
      expect(await option(/^New worktree/)).toBeVisible();
    });

    it("keeps the keyboard on the row the user chose while the folder check ran, so Enter opens it and moves nothing", async () => {
      let finish: (read: ThreadMovePreflight) => void = () => {};
      vi.mocked(mockTransport.readThreadMovePreflight).mockReturnValue(new Promise((resolve) => { finish = resolve; }));
      const user = await openDialog(GIT.id);
      expect(await option(/^Move to /)).toHaveAttribute("aria-selected", "true");

      await user.keyboard("{ArrowDown}");
      expect(await option("Run in a worktree")).toHaveAttribute("aria-selected", "true");
      await act(async () => finish(preflight("D:\\src")));
      await screen.findByText(/^Old folder deleted/);
      await user.keyboard("{Enter}");

      expect(await option(/^New worktree/)).toBeVisible();
      expect(mockTransport.moveThreadToProject).not.toHaveBeenCalled();
    });

    it("offers a worktree only for a repository", async () => {
      await openDialog(ALPHA.id);

      await option("Move to alpha");
      expect(screen.queryByRole("option", { name: "Run in a worktree" })).toBeNull();
    });

    it("starts a new worktree from the project's branch with one Enter on its row", async () => {
      const user = await openDialog(GIT.id);
      await user.click(await option("Run in a worktree"));

      const row = await option(/^New worktree/);
      await waitFor(() => expect(row).toHaveTextContent("from main"));
      await user.keyboard("{Enter}");

      await waitFor(() => expect(mockTransport.moveThreadToProject).toHaveBeenCalledExactlyOnceWith({
        threadId: THREAD.id,
        workspaceId: GIT.id,
        target: { kind: "new-worktree", source: { kind: "branch", baseBranch: "main", startFromOrigin: false } },
      }));
    });

    it("opens the branch list with the right arrow, and a branch picked there is the move", async () => {
      const user = await openDialog(GIT.id);
      await user.click(await option("Run in a worktree"));
      await waitFor(() => expect(screen.getByRole("option", { name: /^New worktree/ })).toHaveTextContent("from main"));

      await user.keyboard("{ArrowRight}");
      await user.click(await option("feature/palette"));

      await waitFor(() => expect(mockTransport.moveThreadToProject).toHaveBeenCalledExactlyOnceWith({
        threadId: THREAD.id,
        workspaceId: GIT.id,
        target: { kind: "new-worktree", source: { kind: "branch", baseBranch: "feature/palette", startFromOrigin: false } },
      }));
    });

    it("moves into a worktree the project already has", async () => {
      const user = await openDialog(GIT.id);
      await user.click(await option("Run in a worktree"));

      await user.click(await option(/^gitty-journal/));

      await waitFor(() => expect(mockTransport.moveThreadToProject).toHaveBeenCalledExactlyOnceWith({
        threadId: THREAD.id,
        workspaceId: GIT.id,
        target: { kind: "existing-worktree", worktreePath: "/work/gitty-journal" },
      }));
    });
  });

  describe("a new project", () => {
    it("shows the copy as a bar with the drive, and becomes the move once every byte is across", async () => {
      const user = await openDialog(null);
      await user.click(await option("New project"));
      await startNewProjectMove(user);

      push(copyingFrame(2, 12));

      const bar = await screen.findByRole("progressbar", { name: "Copying to D:" });
      expect(bar).toHaveAttribute("aria-valuenow", "25");
      expect(screen.queryByRole("option")).toBeNull();

      push(copyingFrame(3, 48));

      expect(await screen.findByRole("status")).toHaveTextContent("Moving thread");
      expect(screen.queryByRole("progressbar")).toBeNull();

      push(endFrame(4, { status: "created", workspaceId: HIDDEN.id }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(useSidebarUiStore.getState().expandedProjects.has(HIDDEN.id)).toBe(true);
    });

    it("says why Create is missing while a thread in the folder is running, and brings it back when that thread stops", async () => {
      useThreadStore.setState({ runningThreadIds: new Set([SHARER.id]) });
      vi.mocked(mockTransport.readThreadMovePreflight).mockResolvedValue(preflight("D:\\src", [SHARER.title]));
      const user = await openDialog(null);
      await user.click(await option("New project"));

      expect(await screen.findByText("“Branch: WAL checkpoint tuning” is running. Create the project once it stops.")).toBeVisible();
      expect(screen.queryByRole("option", { name: /^Create / })).toBeNull();

      act(() => useThreadStore.setState({ runningThreadIds: new Set() }));

      await option(`Create ${SUGGESTED_NAME} D:\\src`);
    });

    it("lists the other threads that move along only when asked", async () => {
      vi.mocked(mockTransport.readThreadMovePreflight).mockResolvedValue(preflight("D:\\src", [SHARER.title]));
      const user = await openDialog(null);
      await user.click(await option("New project"));

      const row = await option("1 other thread in this folder moves too Show");
      expect(screen.queryByText(SHARER.title)).toBeNull();

      await user.click(row);
      expect(within(screen.getByRole("list", { name: "Other threads in this folder" })).getByText(SHARER.title)).toBeVisible();

      await user.click(await option("1 other thread in this folder moves too Hide"));
      expect(screen.queryByText(SHARER.title)).toBeNull();
    });

    it("shows a failed copy as one line that names the drive, and keeps Create for a retry", async () => {
      const user = await openDialog(null);
      await user.click(await option("New project"));
      await startNewProjectMove(user);

      push(endFrame(2, { status: "failed", error: "ENOSPC: no space left on device", cause: { kind: "no-space", drive: "D:" }, copy: { kind: "removed" } }));

      expect(await screen.findByRole("alert")).toHaveTextContent("D: is full. Free up space on D:, or choose another location.");
      expect(screen.getAllByRole("alert")).toHaveLength(1);
      expect(screen.getByLabelText("Project name")).toHaveValue(SUGGESTED_NAME);
      expect(await option(`Create ${SUGGESTED_NAME} D:\\src`)).toBeVisible();
      // A copy that failed can succeed on a retry, unlike a name or location the server refused.
      expect(screen.getByText("Try again")).toBeVisible();
    });

    it("leaves only Close when the rollback could not finish, with what to do in a paragraph", async () => {
      const user = await openDialog(null);
      await user.click(await option("New project"));
      await startNewProjectMove(user);

      push(endFrame(2, { status: "rollback-pending", error: "EPERM: operation not permitted", markerPath: "/home/.mcode/no-project/a/.mcode-move.json", cause: { kind: "permission" }, copyPath: null }));

      expect(await screen.findByRole("alert")).toHaveTextContent("Mcode couldn't put the folder back.");
      expect(screen.getByText(/The threads in this folder can't run until Mcode finishes/)).toBeVisible();
      expect(screen.queryByRole("option")).toBeNull();
      expect(screen.getByLabelText("Project name")).toHaveAttribute("readonly");

      await userEvent.setup().keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    });
  });
});
