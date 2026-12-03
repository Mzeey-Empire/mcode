import { createMockThread, createMockWorkspace } from "@mcode/contracts/testing";
import type { GitRef } from "@mcode/contracts/git";
import type { ThreadMovePreflight, ThreadMoveResult } from "@mcode/contracts/ws/methods";
import type { WorkspaceMoveFrame, WorkspaceMoveResult } from "@mcode/contracts/ws/workspace-move";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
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

function phaseFrame(revision: number, phase: WorkspaceMoveFrame["phase"], copiedMb: number, totalMb = 48): WorkspaceMoveFrame {
  return { operationId: OPERATION, revision, phase, copiedBytes: copiedMb * MB, totalBytes: totalMb * MB };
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
const moveButton = () => screen.findByRole("button", { name: "Move" });
/** The form's one action: Create, or Try again once a failure that a retry can pass stands. It stays in place, disabled, until it could work. */
const createButton = () => screen.findByRole("button", { name: /^(Create|Try again)$/ });
const createEnabled = async () => { await waitFor(async () => expect(await createButton()).not.toHaveAttribute("aria-disabled", "true")); };

async function openDialog(droppedOn: string | null): Promise<UserEvent> {
  const user = userEvent.setup();
  render(<MoveThreadDialogHost />);
  act(() => openMoveThreadDialog(THREAD.id, droppedOn));
  await screen.findByRole("dialog", { name: "Move to project" });
  return user;
}

async function startNewProjectMove(user: UserEvent): Promise<void> {
  vi.mocked(mockTransport.createProjectFromFolder).mockResolvedValueOnce({ operationId: OPERATION });
  await createEnabled();
  await user.click(await createButton());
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
    vi.mocked(mockTransport.cancelProjectMove).mockReset().mockResolvedValue({ cancelled: false });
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
    it("replaces the step with a status and ignores Esc and the keys until the move ends", async () => {
      let finish: (result: ThreadMoveResult) => void = () => {};
      vi.mocked(mockTransport.moveThreadToProject).mockReturnValue(new Promise((resolve) => { finish = resolve; }));
      const user = await openDialog(ALPHA.id);

      await user.click(await moveButton());

      const steps = await screen.findByRole("list", { name: "Progress" });
      expect(steps).toHaveTextContent("In progress: Move thread");
      expect(screen.getByRole("heading", { name: "Move to alpha" })).toBeVisible();
      // Move left the page, so the steps hold the focus: Esc and a click outside must still reach the dialog.
      expect(steps.parentElement).toHaveFocus();
      expect(screen.queryByRole("button")).toBeNull();
      await user.keyboard("{Escape}{Backspace}{Enter}");
      expect(await screen.findByRole("dialog", { name: "Move to project" })).toBeVisible();
      expect(mockTransport.moveThreadToProject).toHaveBeenCalledTimes(1);

      await act(async () => finish({ status: "moved", thread: { ...THREAD, workspace_id: ALPHA.id } }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    });

    it("leaves only closing when the server could not confirm the move, and sends no second request", async () => {
      vi.mocked(mockTransport.moveThreadToProject).mockResolvedValue({ status: "unconfirmed", error: "database is locked" });
      const user = await openDialog(ALPHA.id);

      await user.click(await moveButton());

      expect(await screen.findByRole("alert")).toHaveTextContent("Lost contact during the move.");
      expect(screen.getByText("If it finished, the thread is in alpha. If not, it's still in No project. Check the sidebar once Mcode reconnects.")).toBeVisible();
      expect(screen.queryByRole("button", { name: /^(Move|Try again)$/ })).toBeNull();
      expect(screen.getByRole("heading", { name: "Move to alpha" })).toBeVisible();
      // Close takes the focus the Move button had, so Enter closes instead of moving again.
      expect(screen.getByRole("button", { name: "Close" })).toHaveFocus();
      await user.keyboard("{Enter}");
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(mockTransport.moveThreadToProject).toHaveBeenCalledTimes(1);
    });

    it("lets the user try again when the request got no reply", async () => {
      vi.mocked(mockTransport.moveThreadToProject).mockRejectedValueOnce(new Error("socket closed"));
      const user = await openDialog(ALPHA.id);

      await user.click(await moveButton());

      expect(await screen.findByRole("alert")).toHaveTextContent("Mcode could not confirm the move.");
      await user.click(await screen.findByRole("button", { name: "Try again" }));
      await waitFor(() => expect(mockTransport.moveThreadToProject).toHaveBeenCalledTimes(2));
    });

    it("names the branch a repository's own checkout is on, and moves into it", async () => {
      const user = await openDialog(GIT.id);

      expect(await screen.findByText("On main")).toBeVisible();
      await user.click(await moveButton());

      await waitFor(() => expect(mockTransport.moveThreadToProject).toHaveBeenCalledExactlyOnceWith({ threadId: THREAD.id, workspaceId: GIT.id, target: { kind: "local" } }));
    });
  });

  describe("a new project", () => {
    it("lists the copy with the drive and a percentage, and moves to the thread once the server says the copy ended", async () => {
      const user = await openDialog(null);
      await user.click(await option("New project"));
      await startNewProjectMove(user);

      // Until a checkpoint says there is a copy, the move is the thread alone.
      expect(screen.getByRole("list", { name: "Progress" })).toHaveTextContent("In progress: Move thread");
      expect(screen.getByRole("heading", { name: `Move to ${SUGGESTED_NAME}` })).toBeVisible();

      push(copyingFrame(2, 12));

      const bar = await screen.findByRole("progressbar", { name: "Copy progress" });
      expect(bar).toHaveAttribute("aria-valuenow", "25");
      const steps = screen.getByRole("list", { name: "Progress" });
      expect(steps).toHaveTextContent("In progress: Copy files to D:25%");
      expect(steps).toHaveTextContent("Not started: Move thread");
      expect(screen.queryByRole("option")).toBeNull();

      // Every byte across is still the copying checkpoint: the copy is not done until the server says so.
      push(copyingFrame(3, 48));
      expect(screen.getByRole("progressbar", { name: "Copy progress" })).toHaveAttribute("aria-valuenow", "100");
      expect(screen.getByRole("list", { name: "Progress" })).toHaveTextContent("In progress: Copy files to D:");

      push(phaseFrame(4, "copied", 48));

      await waitFor(() => expect(screen.queryByRole("progressbar")).toBeNull());
      expect(screen.getByRole("list", { name: "Progress" })).toHaveTextContent("Done: Copy files to D:");
      expect(screen.getByRole("list", { name: "Progress" })).toHaveTextContent("In progress: Move thread");

      push(endFrame(5, { status: "created", workspaceId: HIDDEN.id }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(useSidebarUiStore.getState().expandedProjects.has(HIDDEN.id)).toBe(true);
    });

    describe("cancelling the copy", () => {
      async function copyUnderway(): Promise<UserEvent> {
        const user = await openDialog(null);
        await user.click(await option("New project"));
        await startNewProjectMove(user);
        push(copyingFrame(2, 12));
        await screen.findByRole("progressbar", { name: "Copy progress" });
        return user;
      }

      it("is offered only while the copy runs, and asks the server to stop that operation", async () => {
        vi.mocked(mockTransport.cancelProjectMove).mockResolvedValue({ cancelled: true });
        const user = await openDialog(null);
        await user.click(await option("New project"));
        await startNewProjectMove(user);
        expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();

        push(copyingFrame(2, 12));
        await user.click(await screen.findByRole("button", { name: "Cancel" }));

        expect(mockTransport.cancelProjectMove).toHaveBeenCalledExactlyOnceWith({ operationId: OPERATION });
      });

      it("goes away once the server says the copy can no longer be stopped", async () => {
        const user = await copyUnderway();

        await user.click(screen.getByRole("button", { name: "Cancel" }));

        await waitFor(() => expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull());
        expect(screen.getByRole("progressbar", { name: "Copy progress" })).toBeVisible();
      });

      it("stays when the request got no answer, so the user can ask again", async () => {
        vi.mocked(mockTransport.cancelProjectMove).mockRejectedValueOnce(new Error("socket closed"));
        const user = await copyUnderway();

        await user.click(screen.getByRole("button", { name: "Cancel" }));
        await waitFor(() => expect(mockTransport.cancelProjectMove).toHaveBeenCalledTimes(1));
        await user.click(await screen.findByRole("button", { name: "Cancel" }));

        expect(mockTransport.cancelProjectMove).toHaveBeenCalledTimes(2);
      });

      it("is the key Esc presses while copying, and Esc does not close the dialog", async () => {
        vi.mocked(mockTransport.cancelProjectMove).mockResolvedValue({ cancelled: true });
        const user = await copyUnderway();

        await user.keyboard("{Escape}");

        await waitFor(() => expect(mockTransport.cancelProjectMove).toHaveBeenCalledExactlyOnceWith({ operationId: OPERATION }));
        expect(await screen.findByRole("dialog", { name: "Move to project" })).toBeVisible();
      });

      it("is gone after the copy ends, and Esc then does nothing", async () => {
        const user = await copyUnderway();

        push(phaseFrame(3, "copied", 48));
        await waitFor(() => expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull());
        await user.keyboard("{Escape}");

        expect(mockTransport.cancelProjectMove).not.toHaveBeenCalled();
        expect(await screen.findByRole("dialog", { name: "Move to project" })).toBeVisible();
      });

      it("lands on the form with the copy cancelled and Create to start over", async () => {
        vi.mocked(mockTransport.cancelProjectMove).mockResolvedValue({ cancelled: true });
        const user = await copyUnderway();

        await user.click(screen.getByRole("button", { name: "Cancel" }));
        push(endFrame(3, { status: "failed", error: "cancelled", cause: { kind: "cancelled" }, copy: { kind: "removed" } }));

        const outcome = await screen.findByRole("status");
        expect(outcome).toHaveTextContent("Copy cancelled.");
        expect(outcome).toHaveTextContent("The partial copy was removed. Your files are still in the old folder.");
        expect(screen.queryByRole("alert")).toBeNull();
        expect(screen.getByLabelText("Name")).toHaveValue(SUGGESTED_NAME);
        expect(await screen.findByRole("button", { name: "Create" })).not.toHaveAttribute("aria-disabled", "true");
      });
    });

    it("says why Create is missing while a thread in the folder is running, and brings it back when that thread stops", async () => {
      useThreadStore.setState({ runningThreadIds: new Set([SHARER.id]) });
      vi.mocked(mockTransport.readThreadMovePreflight).mockResolvedValue(preflight("D:\\src", [SHARER.title]));
      const user = await openDialog(null);
      await user.click(await option("New project"));

      expect(await screen.findByText("“Branch: WAL checkpoint tuning” is running. Create the project once it stops.")).toBeVisible();
      expect(await createButton()).toHaveAttribute("aria-disabled", "true");

      act(() => useThreadStore.setState({ runningThreadIds: new Set() }));

      await createEnabled();
    });

    it("names the other threads that move along, because the folder they share becomes the project", async () => {
      vi.mocked(mockTransport.readThreadMovePreflight).mockResolvedValue(preflight("D:\\src", [SHARER.title]));
      const user = await openDialog(null);
      await user.click(await option("New project"));

      expect(await screen.findByText(`Also moves 1 thread: ${SHARER.title}`)).toBeVisible();
    });

    it("shows a failed copy as one line that names the drive, and keeps Create for a retry", async () => {
      const user = await openDialog(null);
      await user.click(await option("New project"));
      await startNewProjectMove(user);

      push(endFrame(2, { status: "failed", error: "ENOSPC: no space left on device", cause: { kind: "no-space", drive: "D:" }, copy: { kind: "removed" } }));

      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent("D: is full.");
      expect(alert).toHaveTextContent("Your files are still in the old folder. Free up space, or choose another location.");
      expect(screen.getAllByRole("alert")).toHaveLength(1);
      expect(screen.getByLabelText("Name")).toHaveValue(SUGGESTED_NAME);
      // A copy that failed can succeed on a retry, unlike a name or location the server refused.
      expect(await screen.findByRole("button", { name: "Try again" })).not.toHaveAttribute("aria-disabled", "true");
    });

    it("leaves only Close when the rollback could not finish, with what to do in a paragraph", async () => {
      const user = await openDialog(null);
      await user.click(await option("New project"));
      await startNewProjectMove(user);

      push(endFrame(2, { status: "rollback-pending", error: "EPERM: operation not permitted", markerPath: "/home/.mcode/no-project/a/.mcode-move.json", cause: { kind: "permission" }, copyPath: null }));

      expect(await screen.findByRole("alert")).toHaveTextContent("Mcode couldn't put the folder back.");
      expect(screen.getByText(/The threads in this folder can't run until Mcode finishes/)).toBeVisible();
      expect(screen.queryByRole("option")).toBeNull();
      expect(screen.queryByLabelText("Name")).toBeNull();

      await userEvent.setup().keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    });
  });
});
