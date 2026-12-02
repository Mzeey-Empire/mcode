import { createMockThread, createMockWorkspace } from "@mcode/contracts/testing";
import type { ThreadMovePreflight } from "@mcode/contracts/ws/methods";
import type { WorkspaceMoveFrame, WorkspaceMoveResult } from "@mcode/contracts/ws/workspace-move";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockTransport } from "@/__tests__/mocks/transport";

vi.mock("@/transport", async () => ({
  ...(await vi.importActual("@/transport")),
  getTransport: () => mockTransport,
}));

import { useConnectionStore } from "@/stores/connectionStore";
import { useThreadStore } from "@/stores/threadStore";
import { pushEmitter } from "@/transport/ws-transport";
import { useSidebarUiStore } from "../../sidebar/sidebar-ui-store";
import { useWorkspaceStore } from "../../state/workspaceStore";
import { MoveThreadDialogHost } from "../MoveThreadDialog";
import { closeMoveThreadDialog, openMoveThreadDialog } from "../move-thread-store";


const ALPHA = createMockWorkspace({ id: "ws-alpha", name: "alpha", path: "/work/alpha", is_git_repo: false });
const HIDDEN = createMockWorkspace({ id: "ws-hidden", name: "No project", path: "/home/.mcode/no-project/a", kind: "no_project", is_git_repo: false });
const THREAD = createMockThread({ id: "t-1", title: "SQLite WAL vs rollback journal", workspace_id: HIDDEN.id });
const OPERATION = "op-1";
const SUGGESTED_NAME = "sqlite-wal-vs-rollback";
const MB = 1024 * 1024;
const FAILED_RESULT: WorkspaceMoveResult = { status: "failed", error: "EBUSY: resource busy or locked, rename 'a'", cause: { kind: "in-use" }, copy: null };
const IN_USE_LEAD = "A file in the old folder is in use.";
const IN_USE_SUB = "Close any app using it, then try again.";
const RESULT_UNKNOWN = "Lost contact during the move.";
const SIDEBAR_NOTICE = /Check the sidebar once Mcode reconnects/;

const PREFLIGHT: ThreadMovePreflight = {
  hasFiles: true,
  otherThreadsInFolder: { count: 0, titles: [] },
  deadline: new Date(2026, 11, 3, 12).toISOString(),
  suggestedName: SUGGESTED_NAME,
  defaultLocation: "~/src",
};

function frame(revision: number, result?: WorkspaceMoveResult): WorkspaceMoveFrame {
  return { operationId: OPERATION, revision, phase: result ? "done" : "renamed", copiedBytes: null, totalBytes: null, ...(result ? { result } : {}) };
}

function copyingFrame(revision: number, copiedMb: number, totalMb = 48): WorkspaceMoveFrame {
  return { operationId: OPERATION, revision, phase: "copying", copiedBytes: copiedMb * MB, totalBytes: totalMb * MB };
}

function push(next: WorkspaceMoveFrame): void {
  act(() => pushEmitter.emit("workspace.move.progress", next));
}

/** The running view's steps, which every running move shows in the same list. */
const progress = () => screen.getByRole("list", { name: "Progress" });
const expectInUse = (alert: HTMLElement) => {
  expect(alert).toHaveTextContent(IN_USE_LEAD);
  expect(alert).toHaveTextContent(IN_USE_SUB);
};

const read = () => vi.mocked(mockTransport.readWorkspaceMoveStatus);
const threadLookups = () => read().mock.calls.filter(([input]) => "threadId" in input);
const operationReads = () => read().mock.calls.filter(([input]) => "operationId" in input);

const option = (name: string | RegExp) => screen.findByRole("option", { name });
const nameField = () => screen.getByLabelText("Name");
/** The form's one action: Create, or Try again once a failure that a retry can pass stands. It stays in place, disabled, until it could work. */
const createButton = () => screen.findByRole("button", { name: /^(Create|Try again)$/ });
const createEnabled = async () => { await waitFor(async () => expect(await createButton()).not.toHaveAttribute("aria-disabled", "true")); };

async function openDialog(): Promise<UserEvent> {
  const user = userEvent.setup();
  render(<MoveThreadDialogHost />);
  act(() => openMoveThreadDialog(THREAD.id, null));
  await screen.findByRole("dialog", { name: "Move to project" });
  return user;
}

/** The new project step, with the folder check answered and the look for a running move over. */
async function openNewProject(): Promise<UserEvent> {
  const user = await openDialog();
  await user.click(await option("New project"));
  await waitFor(() => expect(nameField()).toHaveValue(SUGGESTED_NAME));
  await createEnabled();
  return user;
}

/** Clicks Create with only the timeouts faked, so the status read's backoff is under the test's control. */
async function createWithFakeBackoff(): Promise<void> {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Create" })); });
}

const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(10_000); });

describe("MoveThreadDialog following a new-project move", () => {
  beforeEach(() => {
    Element.prototype.scrollIntoView = () => {};
    useWorkspaceStore.setState({
      workspaces: [ALPHA, HIDDEN],
      workspacesLoaded: true,
      threads: [THREAD],
      activeThreadId: THREAD.id,
      activeWorkspaceId: HIDDEN.id,
      pendingNewThread: false,
    });
    vi.mocked(mockTransport.readThreadMovePreflight).mockReset().mockResolvedValue(PREFLIGHT);
    vi.mocked(mockTransport.createProjectFromFolder).mockReset();
    vi.mocked(mockTransport.moveThreadToProject).mockReset();
    read().mockReset().mockResolvedValue(null);
    useThreadStore.setState({ runningThreadIds: new Set() });
    useSidebarUiStore.setState({ expandedProjects: new Set() });
  });

  afterEach(() => {
    vi.useRealTimers();
    useConnectionStore.setState({ status: "connecting" });
    cleanup();
    closeMoveThreadDialog();
    useThreadStore.setState({ runningThreadIds: new Set() });
    useWorkspaceStore.setState({ workspaces: [], threads: [], activeThreadId: null, activeWorkspaceId: null });
  });

  describe("a move that already runs when the dialog opens", () => {
    it("opens on the new project's step, named for it, instead of the project list", async () => {
      read().mockResolvedValue(frame(1));

      await openDialog();

      await screen.findByRole("list", { name: "Progress" });
      expect(progress()).toHaveTextContent("In progress: Move thread");
      expect(screen.getByRole("heading", { name: "Move to a new project" })).toBeVisible();
      expect(screen.queryByRole("option")).toBeNull();
    });

    it("moves a user who is already on a project's step over to the move it finds", async () => {
      let endLookup: (found: WorkspaceMoveFrame) => void = () => {};
      read().mockImplementation((input) => "threadId" in input ? new Promise((resolve) => { endLookup = resolve; }) : Promise.resolve(frame(1)));
      const user = await openDialog();
      await user.click(await option("alpha"));
      await screen.findByRole("heading", { name: "Move to alpha" });

      await act(async () => endLookup(frame(1)));

      await screen.findByRole("list", { name: "Progress" });
      expect(progress()).toHaveTextContent("In progress: Move thread");
      expect(screen.getByRole("heading", { name: "Move to a new project" })).toBeVisible();
      expect(screen.queryByRole("heading", { name: "Move to alpha" })).toBeNull();
      expect(screen.queryByRole("option")).toBeNull();
    });

    it("shows its failure on the new project's step, with the way back to the list", async () => {
      read().mockResolvedValue(frame(1));
      const user = await openDialog();
      await screen.findByRole("list", { name: "Progress" });

      push(frame(2, FAILED_RESULT));

      expectInUse(await screen.findByRole("alert"));
      expect(nameField()).toHaveValue(SUGGESTED_NAME);

      await user.click(screen.getByRole("button", { name: "Back" }));
      expect(await option("alpha")).toBeVisible();
      expect(screen.queryByRole("alert")).toBeNull();
    });
  });

  describe("the look for a running move", () => {
    it("keeps Create away until it ends, then offers it when nothing runs", async () => {
      let endLookup: (found: WorkspaceMoveFrame | null) => void = () => {};
      read().mockImplementation(() => new Promise((resolve) => { endLookup = resolve; }));
      const user = await openDialog();
      await user.click(await option("New project"));
      await waitFor(() => expect(nameField()).toHaveValue(SUGGESTED_NAME));

      expect(await createButton()).toHaveAttribute("aria-disabled", "true");

      await act(async () => endLookup(null));

      await createEnabled();
      expect(mockTransport.createProjectFromFolder).not.toHaveBeenCalled();
    });

    it("never offers Create once it finds a running move, and follows that move to its result", async () => {
      let endLookup: (found: WorkspaceMoveFrame | null) => void = () => {};
      read().mockImplementation((input) => "threadId" in input ? new Promise((resolve) => { endLookup = resolve; }) : Promise.resolve(frame(1)));
      const user = await openDialog();
      await user.click(await option("New project"));
      await waitFor(() => expect(nameField()).toHaveValue(SUGGESTED_NAME));

      await act(async () => endLookup(frame(1)));
      await screen.findByRole("list", { name: "Progress" });
      expect(progress()).toHaveTextContent("In progress: Move thread");
      push(frame(2, FAILED_RESULT));

      expectInUse(await screen.findByRole("alert"));
      expect(mockTransport.createProjectFromFolder).not.toHaveBeenCalled();
    });

    it("says it could not check, keeps Create away, and follows the running move after Retry", async () => {
      const error = new Error("socket closed");
      let failFirstRead = () => {};
      read()
        .mockImplementationOnce(() => new Promise((_resolve, reject) => { failFirstRead = () => reject(error); }))
        .mockRejectedValueOnce(error)
        .mockRejectedValueOnce(error)
        .mockResolvedValue(frame(1));
      const user = await openDialog();
      await user.click(await option("New project"));
      await waitFor(() => expect(nameField()).toHaveValue(SUGGESTED_NAME));

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      await act(async () => {
        failFirstRead();
        await vi.advanceTimersByTimeAsync(1_500);
      });

      expect(screen.getByRole("alert")).toHaveTextContent("Couldn't check this thread's folder.");
      expect(screen.getByRole("button", { name: "Create" })).toHaveAttribute("aria-disabled", "true");
      expect(threadLookups()).toHaveLength(3);

      await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Retry" })); });

      // The dialog moved to the step that follows the move it found.
      expect(progress()).toHaveTextContent("In progress: Move thread");
      expect(mockTransport.createProjectFromFolder).not.toHaveBeenCalled();
    });

    it("shows the result of a move that finished between the look and the subscription", async () => {
      read().mockImplementation(async (input) => "threadId" in input ? frame(1) : frame(4, FAILED_RESULT));

      await openDialog();

      expectInUse(await screen.findByRole("alert"));
      expect(read()).toHaveBeenNthCalledWith(1, { threadId: THREAD.id });
      expect(read()).toHaveBeenNthCalledWith(2, { operationId: OPERATION });
    });
  });

  describe("the frames of the move", () => {
    it("ignores progress frames of another move", async () => {
      const user = await openNewProject();
      vi.mocked(mockTransport.createProjectFromFolder).mockResolvedValueOnce({ operationId: OPERATION });
      await user.click(await createButton());
      await waitFor(() => expect(read()).toHaveBeenCalledWith({ operationId: OPERATION }));

      act(() => pushEmitter.emit("workspace.move.progress", { ...frame(9, { status: "created", workspaceId: "ws-other" }), operationId: "op-other" }));

      expect(progress()).toHaveTextContent("In progress: Move thread");
      expect(screen.getByRole("dialog", { name: "Move to project" })).toBeVisible();
    });

    it("keeps the newer of a pushed frame and an older status read that lands after it", async () => {
      let answerStatus: (answer: WorkspaceMoveFrame) => void = () => {};
      const user = await openNewProject();
      read().mockImplementation((input) => "operationId" in input ? new Promise((resolve) => { answerStatus = resolve; }) : Promise.resolve(null));
      vi.mocked(mockTransport.createProjectFromFolder).mockResolvedValueOnce({ operationId: OPERATION });
      await user.click(await createButton());
      await waitFor(() => expect(read()).toHaveBeenCalledWith({ operationId: OPERATION }));

      push(frame(3, { status: "failed", error: "EBUSY: locked", cause: { kind: "other" }, copy: null }));
      await act(async () => answerStatus(frame(1)));

      expect(await screen.findByRole("alert")).toHaveTextContent("Your files are still in the old folder.");
      expect(screen.queryByRole("list", { name: "Progress" })).toBeNull();
    });
  });

  describe("when the status of a started move cannot be read", () => {
    async function startWithStatusReads(outcomes: readonly (WorkspaceMoveFrame | Error)[]): Promise<void> {
      await openNewProject();
      const queue = [...outcomes];
      read().mockImplementation(async (input) => {
        if ("threadId" in input) return null;
        const next = queue.shift() ?? new Error("socket closed");
        if (next instanceof Error) throw next;
        return next;
      });
      vi.mocked(mockTransport.createProjectFromFolder).mockResolvedValueOnce({ operationId: OPERATION });
      await createWithFakeBackoff();
    }

    it("ends the moving status with the sidebar notice, and leaves only closing", async () => {
      await startWithStatusReads([]);
      expect(progress()).toHaveTextContent("In progress: Move thread");

      await settle();

      expect(screen.getByRole("alert")).toHaveTextContent(RESULT_UNKNOWN);
      expect(screen.getByText(SIDEBAR_NOTICE)).toBeVisible();
      expect(screen.queryByRole("list", { name: "Progress" })).toBeNull();
      expect(screen.queryByRole("option")).toBeNull();
      expect(screen.queryByRole("button", { name: "Back" })).toBeNull();
      expect(screen.queryByLabelText("Name")).toBeNull();
      expect(operationReads()).toHaveLength(3);
      expect(mockTransport.createProjectFromFolder).toHaveBeenCalledTimes(1);

      vi.useRealTimers();
      await userEvent.setup().keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    });

    it("shows the terminal frame that arrives afterwards", async () => {
      await startWithStatusReads([]);
      await settle();
      expect(screen.getByRole("alert")).toHaveTextContent(RESULT_UNKNOWN);

      push(frame(4, FAILED_RESULT));

      expectInUse(screen.getByRole("alert"));
    });

    it("shows the real result when a later attempt succeeds", async () => {
      await startWithStatusReads([new Error("socket closed"), frame(4, FAILED_RESULT)]);

      await settle();

      expectInUse(screen.getByRole("alert"));
      expect(screen.queryByText(RESULT_UNKNOWN)).toBeNull();
    });

    it("keeps following the move once a frame has arrived, because the pushes work", async () => {
      await startWithStatusReads([]);
      push(frame(2));

      await settle();

      expect(progress()).toHaveTextContent("In progress: Move thread");
      expect(screen.queryByText(RESULT_UNKNOWN)).toBeNull();
    });

    it("reads the result again after a reconnect", async () => {
      await startWithStatusReads([]);
      await settle();
      expect(screen.getByRole("alert")).toHaveTextContent(RESULT_UNKNOWN);
      let finishRead: (answer: WorkspaceMoveFrame) => void = () => {};
      read().mockImplementationOnce(() => new Promise((resolve) => { finishRead = resolve; }));

      await act(async () => {
        useConnectionStore.setState({ status: "connecting" });
        useConnectionStore.setState({ status: "connected" });
      });
      expect(operationReads()).toHaveLength(4);
      await act(async () => finishRead(frame(4, FAILED_RESULT)));

      expectInUse(screen.getByRole("alert"));
    });

    it("restores the copy's progress when a reconnect returns the same revision after the reads failed", async () => {
      const inProgress = copyingFrame(7, 10);
      await startWithStatusReads([inProgress]);
      expect(screen.getByRole("progressbar", { name: "Copy progress" })).toHaveAttribute("aria-valuenow", "20");
      const reconnect = () => act(async () => {
        useConnectionStore.setState({ status: "reconnecting" });
        useConnectionStore.setState({ status: "connected" });
      });

      await reconnect();
      await settle();
      expect(screen.getByRole("alert")).toHaveTextContent(RESULT_UNKNOWN);
      expect(screen.queryByRole("progressbar")).toBeNull();

      read().mockResolvedValueOnce(inProgress);
      await reconnect();

      expect(screen.queryByText(RESULT_UNKNOWN)).toBeNull();
      expect(screen.getByRole("progressbar", { name: "Copy progress" })).toHaveAttribute("aria-valuenow", "20");
    });
  });

  describe("a create request whose reply was lost", () => {
    it("follows the move the server did start, instead of offering Try again", async () => {
      const user = await openNewProject();
      vi.mocked(mockTransport.createProjectFromFolder).mockRejectedValueOnce(new Error("socket closed"));
      read().mockImplementation(async () => frame(1));

      await user.click(await createButton());

      await screen.findByRole("list", { name: "Progress" });
      expect(progress()).toHaveTextContent("In progress: Move thread");
      expect(screen.queryByRole("option")).toBeNull();
      expect(screen.queryByText("Try again")).toBeNull();

      push(frame(2, FAILED_RESULT));
      expectInUse(await screen.findByRole("alert"));
      expect(mockTransport.createProjectFromFolder).toHaveBeenCalledTimes(1);
    });

    it("leaves only closing when the thread has no move yet, because the first request may still be starting one", async () => {
      const user = await openNewProject();
      vi.mocked(mockTransport.createProjectFromFolder).mockRejectedValueOnce(new Error("socket closed"));

      await user.click(await createButton());

      expect(await screen.findByRole("alert")).toHaveTextContent(RESULT_UNKNOWN);
      expect(screen.getByText(SIDEBAR_NOTICE)).toBeVisible();
      expect(screen.queryByRole("option")).toBeNull();
      expect(screen.queryByText("Try again")).toBeNull();
      expect(mockTransport.createProjectFromFolder).toHaveBeenCalledTimes(1);
      // One look when the dialog opened, one for the lost reply.
      expect(threadLookups()).toHaveLength(2);
    });

    it("leaves only closing when the thread's move cannot be read either, and never sends a second request", async () => {
      await openNewProject();
      vi.mocked(mockTransport.createProjectFromFolder).mockRejectedValueOnce(new Error("socket closed"));
      read().mockRejectedValue(new Error("socket closed"));
      await createWithFakeBackoff();

      await settle();

      expect(screen.getByRole("alert")).toHaveTextContent(RESULT_UNKNOWN);
      expect(screen.getByText(SIDEBAR_NOTICE)).toBeVisible();
      expect(screen.queryByRole("option")).toBeNull();
      expect(screen.queryByText("Try again")).toBeNull();
      expect(mockTransport.createProjectFromFolder).toHaveBeenCalledTimes(1);
    });
  });

  describe("how a failed copy is worded", () => {
    it("tells a file in use from a failed copy, and never as a problem with the location", async () => {
      const user = await openNewProject();
      vi.mocked(mockTransport.createProjectFromFolder).mockResolvedValueOnce({ operationId: OPERATION });
      await user.click(await createButton());
      await waitFor(() => expect(read()).toHaveBeenCalledWith({ operationId: OPERATION }));

      push(frame(2, FAILED_RESULT));

      const alert = await screen.findByRole("alert");
      expectInUse(alert);
      expect(alert).not.toHaveTextContent(/location/i);
      expect(nameField()).not.toHaveAttribute("aria-invalid", "true");
      // The same attempt can be tried again once the app lets go of the file.
      expect(await createButton()).toBeVisible();
    });

    it("does not read raw error text that mentions EPERM as a file in use when the cause is other", async () => {
      const user = await openNewProject();
      vi.mocked(mockTransport.createProjectFromFolder).mockResolvedValueOnce({ operationId: OPERATION });
      await user.click(await createButton());
      await waitFor(() => expect(read()).toHaveBeenCalledWith({ operationId: OPERATION }));

      push(frame(2, { status: "failed", error: "EPERM: operation not permitted, rename 'a'", cause: { kind: "other" }, copy: null }));

      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent("Your files are still in the old folder. Check Details, then try again.");
      expect(alert).not.toHaveTextContent("Close any app");
    });
  });
});
