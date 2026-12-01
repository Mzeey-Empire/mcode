import { createMockThread, createMockWorkspace } from "@mcode/contracts/testing";
import type { ThreadMovePreflight } from "@mcode/contracts/ws/methods";
import type { WorkspaceMoveFrame, WorkspaceMoveResult } from "@mcode/contracts/ws/workspace-move";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockTransport } from "@/__tests__/mocks/transport";

vi.mock("@/transport", async () => ({
  ...(await vi.importActual("@/transport")),
  getTransport: () => mockTransport,
}));

import { installListboxLayout } from "@/__tests__/helpers/picker-layout";
import { useConnectionStore } from "@/stores/connectionStore";
import { useThreadStore } from "@/stores/threadStore";
import { pushEmitter } from "@/transport/ws-transport";
import { useSidebarUiStore } from "../../sidebar/sidebar-ui-store";
import { useWorkspaceStore } from "../../state/workspaceStore";
import { MoveThreadDialogHost } from "../MoveThreadDialog";
import { closeMoveThreadDialog, openMoveThreadDialog } from "../move-thread-store";

installListboxLayout();

const ALPHA = createMockWorkspace({ id: "ws-alpha", name: "alpha", path: "/work/alpha", is_git_repo: false });
const HIDDEN = createMockWorkspace({ id: "ws-hidden", name: "No project", path: "/home/.mcode/no-project/a", kind: "no_project", is_git_repo: false });
const THREAD = createMockThread({ id: "t-1", title: "SQLite WAL vs rollback journal", workspace_id: HIDDEN.id });
const SHARER = createMockThread({ id: "t-2", title: "Branch: WAL checkpoint tuning", workspace_id: HIDDEN.id });
const OPERATION = "op-1";
const FAILED_RESULT: WorkspaceMoveResult = { status: "failed", error: "EBUSY: resource busy or locked, rename 'a'", cause: { kind: "in-use" }, copy: null };
/** The failure notice's title, which names the project the move was heading to. */
const MOVE_FAILED = /^Couldn't move the folder to /;

function preflight(sharerTitles: readonly string[] = [SHARER.title], defaultLocation: string | null = "~/src"): ThreadMovePreflight {
  return {
    hasFiles: true,
    otherThreadsInFolder: { count: sharerTitles.length, titles: [...sharerTitles] },
    deadline: new Date(2026, 11, 3, 12).toISOString(),
    suggestedName: "sqlite-wal-vs-rollback",
    ...(defaultLocation === null ? {} : { defaultLocation }),
  };
}

function frame(revision: number, result?: WorkspaceMoveResult): WorkspaceMoveFrame {
  return { operationId: OPERATION, revision, phase: result ? "done" : "renamed", copiedBytes: null, totalBytes: null, ...(result ? { result } : {}) };
}

const MB = 1024 * 1024;

function copyingFrame(revision: number, copiedMb: number, totalMb = 48): WorkspaceMoveFrame {
  return { operationId: OPERATION, revision, phase: "copying", copiedBytes: copiedMb * MB, totalBytes: totalMb * MB };
}

function copyFailedFrame(revision: number, failure: Partial<Extract<WorkspaceMoveResult, { status: "failed" }>> = {}): WorkspaceMoveFrame {
  return frame(revision, { status: "failed", error: "ENOSPC: no space left on device, copyfile 'bench.db'", cause: { kind: "no-space", drive: "D:" }, copy: { kind: "removed" }, ...failure });
}

function seed(workspaces = [ALPHA, HIDDEN]): void {
  useWorkspaceStore.setState({
    workspaces,
    workspacesLoaded: true,
    threads: [THREAD, SHARER],
    activeThreadId: THREAD.id,
    activeWorkspaceId: HIDDEN.id,
    pendingNewThread: false,
  });
}

async function openDialog(): Promise<UserEvent> {
  const user = userEvent.setup();
  render(<MoveThreadDialogHost />);
  act(() => openMoveThreadDialog(THREAD.id));
  await screen.findByRole("dialog", { name: /^Move to / });
  return user;
}

async function openNewProject(): Promise<UserEvent> {
  const user = await openDialog();
  await user.click(screen.getByTestId("new-thread-project-slot"));
  await user.click(await screen.findByRole("button", { name: /^New project from this folder/ }));
  await screen.findByRole("textbox", { name: "Name" });
  return user;
}

const nameField = () => screen.getByRole("textbox", { name: "Name" });
const locationField = () => screen.getByRole("textbox", { name: "Location" });
const createButton = () => screen.getByRole("button", { name: /^(Create project|Try again)$/ });
/** A path set on a line of its own: the path breaks into spans, so the line is found by its whole text. */
const pathLine = (within_: HTMLElement, path: string) =>
  within(within_).getByText((_, element) => element?.tagName === "P" && element.textContent === path);
/** The footer's status while a move runs, in place of every button. */
const movingStatus = () => screen.getByText("Moving the thread");

/** The status region some text sits in: a notice's, or the footer's once a move runs. The footer's is empty until then. */
function statusRegionOf(text: HTMLElement): HTMLElement {
  const region = text.closest<HTMLElement>("[role='status']");
  if (!region) throw new Error(`"${text.textContent}" is not inside a status region`);
  return region;
}

async function retype(user: UserEvent, field: HTMLElement, text: string): Promise<void> {
  await user.clear(field);
  if (text !== "") await user.type(field, text);
}

async function startMove(user: UserEvent): Promise<void> {
  vi.mocked(mockTransport.createProjectFromFolder).mockResolvedValueOnce({ operationId: OPERATION });
  await user.click(createButton());
  await waitFor(() => expect(mockTransport.readWorkspaceMoveStatus).toHaveBeenCalledWith({ operationId: OPERATION }));
}

function push(next: WorkspaceMoveFrame): void {
  act(() => pushEmitter.emit("workspace.move.progress", next));
}

describe("New project from this folder", () => {
  beforeEach(() => {
    Element.prototype.scrollIntoView = () => {};
    seed();
    vi.mocked(mockTransport.readThreadMovePreflight).mockReset().mockResolvedValue(preflight());
    vi.mocked(mockTransport.createProjectFromFolder).mockReset();
    vi.mocked(mockTransport.readWorkspaceMoveStatus).mockReset().mockResolvedValue(null);
    vi.mocked(mockTransport.filesystemBrowse).mockReset();
    useThreadStore.setState({ runningThreadIds: new Set() });
    useSidebarUiStore.setState({ expandedProjects: new Set() });
  });

  afterEach(() => {
    vi.useRealTimers();
    useConnectionStore.setState({ status: "connecting" });
    cleanup();
    closeMoveThreadDialog();
    delete window.desktopBridge;
    useThreadStore.setState({ runningThreadIds: new Set() });
    useWorkspaceStore.setState({ workspaces: [], threads: [], activeThreadId: null, activeWorkspaceId: null });
  });

  describe("form", () => {
    it("fills Name and Location from the server's suggestion", async () => {
      await openNewProject();

      expect(screen.getByRole("heading", { name: "Move to a new project" })).toBeVisible();
      await waitFor(() => expect(nameField()).toHaveValue("sqlite-wal-vs-rollback"));
      expect(locationField()).toHaveValue("~/src");
      expect(createButton()).toBeEnabled();
      expect(screen.queryByText(/Old folder kept/)).toBeNull();
    });

    it("leaves Location empty and Create project off until a folder is chosen when the server remembers no parent", async () => {
      vi.mocked(mockTransport.readThreadMovePreflight).mockResolvedValue(preflight([SHARER.title], null));
      const user = await openNewProject();
      await waitFor(() => expect(nameField()).toHaveValue("sqlite-wal-vs-rollback"));

      expect(locationField()).toHaveValue("");
      expect(createButton()).toBeDisabled();

      await user.type(locationField(), "/work/notes");

      expect(createButton()).toBeEnabled();
    });

    it("sends the typed values, shows the moving status, and closes once the project exists", async () => {
      const user = await openNewProject();
      await waitFor(() => expect(nameField()).toHaveValue("sqlite-wal-vs-rollback"));
      await retype(user, nameField(), "wal-notes");
      await retype(user, locationField(), "  /work/notes  ");

      await startMove(user);

      expect(mockTransport.createProjectFromFolder).toHaveBeenCalledExactlyOnceWith({ threadId: THREAD.id, name: "wal-notes", parentPath: "/work/notes" });
      expect(movingStatus()).toBeVisible();
      expect(statusRegionOf(movingStatus())).toBeVisible();
      expect(document.activeElement).not.toBe(document.body);
      expect(await screen.findByRole("dialog")).toContainElement(document.activeElement as HTMLElement);
      expect(screen.queryByRole("button", { name: /^(Create project|Try again)$/ })).toBeNull();
      expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Close dialog" })).toBeNull();
      expect(nameField()).toHaveAttribute("readonly");
      expect(nameField()).toBeEnabled();
      expect(locationField()).toHaveAttribute("readonly");
      expect(screen.getByRole("button", { name: "Browse…" })).toBeDisabled();
      await user.type(nameField(), "x");
      expect(nameField()).toHaveValue("wal-notes");

      push(frame(2, { status: "created", workspaceId: HIDDEN.id }));

      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(useSidebarUiStore.getState().expandedProjects.has(HIDDEN.id)).toBe(true);
    });

    it.each([
      ["a name another project has", "alpha", "A project named alpha already exists. Choose another name."],
      ["a name another project has in other letters", "ALPHA", "A project named ALPHA already exists. Choose another name."],
      ["a character a folder name cannot hold", "wal notes", "Use letters, numbers, dots, dashes or underscores."],
      ["a Windows reserved name", "con", "con can't be used as a folder name. Choose another name."],
      ["a reserved name with an extension", "NUL.txt", "NUL.txt can't be used as a folder name. Choose another name."],
      ["a trailing dot", "notes.", "notes. can't be used as a folder name. Choose another name."],
    ])("refuses %s before any request, with the exact line", async (_case, name, message) => {
      const user = await openNewProject();
      await waitFor(() => expect(nameField()).toHaveValue("sqlite-wal-vs-rollback"));

      await retype(user, nameField(), name);

      expect(screen.getByText(message)).toBeVisible();
      expect(nameField()).toHaveAttribute("aria-invalid", "true");
      expect(createButton()).toBeDisabled();
      expect(mockTransport.createProjectFromFolder).not.toHaveBeenCalled();
    });

    it("shows no error for an empty name and keeps Create project disabled", async () => {
      const user = await openNewProject();
      await waitFor(() => expect(nameField()).toHaveValue("sqlite-wal-vs-rollback"));

      await retype(user, nameField(), "");

      expect(nameField()).not.toHaveAttribute("aria-invalid");
      expect(createButton()).toBeDisabled();
    });

    it("asks for a full path under Location, and takes absolute, ~ and drive paths", async () => {
      const user = await openNewProject();
      await waitFor(() => expect(locationField()).toHaveValue("~/src"));

      await retype(user, locationField(), "src/projects");
      expect(screen.getByText("Enter a full path, such as ~/src.")).toBeVisible();
      expect(createButton()).toBeDisabled();

      for (const accepted of ["~", "~/src", "/work/src", "D:\\work"]) {
        await retype(user, locationField(), accepted);
        expect(screen.queryByText("Enter a full path, such as ~/src.")).toBeNull();
        expect(createButton()).toBeEnabled();
      }
    });

    it.each([
      ["Project destination already exists", "name", "~/src/sqlite-wal-vs-rollback already exists. Choose another name or location."],
      ["A project with this name already exists", "name", "A project named sqlite-wal-vs-rollback already exists. Choose another name."],
      ["Invalid project name", "name", "Use letters, numbers, dots, dashes or underscores."],
      ["Project location must be an absolute folder", "location", "Enter a full path, such as ~/src."],
    ])("shows the server's refusal %j under the field it is about, and clears it on the next edit", async (error, field, message) => {
      vi.mocked(mockTransport.createProjectFromFolder).mockResolvedValueOnce({ status: "failed", error, cause: { kind: "other" } });
      const user = await openNewProject();
      await waitFor(() => expect(nameField()).toHaveValue("sqlite-wal-vs-rollback"));

      await user.click(createButton());

      expect(await screen.findByText(message)).toBeVisible();
      expect(field === "name" ? nameField() : locationField()).toHaveAttribute("aria-invalid", "true");
      expect(screen.queryByRole("alert")).toBeNull();
      expect(createButton()).toHaveTextContent("Create project");

      await user.type(nameField(), "-2");
      expect(screen.queryByText(message)).toBeNull();
    });
  });

  describe("folder check", () => {
    it("keeps Create project disabled until the read answers", async () => {
      let answer: (read: ThreadMovePreflight) => void = () => {};
      vi.mocked(mockTransport.readThreadMovePreflight).mockReturnValue(new Promise((resolve) => { answer = resolve; }));
      const user = await openNewProject();
      await user.type(nameField(), "wal-notes");
      await user.type(locationField(), "/work/notes");

      expect(createButton()).toBeDisabled();

      await act(async () => answer(preflight()));
      await waitFor(() => expect(createButton()).toBeEnabled());
    });

    it("keeps a Name typed before the read answers and still fills Location from the suggestion", async () => {
      let answer: (read: ThreadMovePreflight) => void = () => {};
      vi.mocked(mockTransport.readThreadMovePreflight).mockReturnValue(new Promise((resolve) => { answer = resolve; }));
      const user = await openNewProject();
      await user.type(nameField(), "wal-notes");
      expect(locationField()).toHaveValue("");

      await act(async () => answer(preflight()));

      await waitFor(() => expect(locationField()).toHaveValue("~/src"));
      expect(nameField()).toHaveValue("wal-notes");
    });

    it("shows a notice and keeps Create project disabled when the read fails, and a successful Retry enables it", async () => {
      vi.mocked(mockTransport.readThreadMovePreflight)
        .mockRejectedValueOnce(new Error("socket closed"))
        .mockResolvedValueOnce(preflight());
      const user = await openNewProject();
      await user.type(nameField(), "wal-notes");
      await user.type(locationField(), "/work/notes");

      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent("Couldn't check this thread's folder");
      expect(createButton()).toBeDisabled();

      await user.click(within(alert).getByRole("button", { name: "Retry" }));

      expect(await screen.findByText("1 other thread works in this folder and moves with it")).toBeVisible();
      expect(screen.queryByText(/Couldn't check this thread's folder/)).toBeNull();
      expect(createButton()).toBeEnabled();
      expect(mockTransport.createProjectFromFolder).not.toHaveBeenCalled();
    });
  });

  describe("notices", () => {
    it("lists the other threads that move with the folder", async () => {
      vi.mocked(mockTransport.readThreadMovePreflight).mockResolvedValue(preflight([SHARER.title, "Compare checkpoint modes"]));
      await openNewProject();

      const notice = statusRegionOf(await screen.findByText("2 other threads work in this folder and move with it"));
      expect(notice).toHaveTextContent("2 other threads work in this folder and move with it");
      expect(within(notice).getAllByRole("listitem").map((item) => item.textContent)).toEqual([SHARER.title, "Compare checkpoint modes"]);
    });

    it("says 1 other thread, singular, for one sharer", async () => {
      await openNewProject();

      expect(await screen.findByText("1 other thread works in this folder and moves with it")).toBeVisible();
      expect(screen.getByText(SHARER.title)).toBeVisible();
    });

    it("shows no sharers notice when the thread is alone in the folder", async () => {
      vi.mocked(mockTransport.readThreadMovePreflight).mockResolvedValue(preflight([]));
      await openNewProject();
      await waitFor(() => expect(nameField()).toHaveValue("sqlite-wal-vs-rollback"));

      expect(screen.queryByText(/other threads? works? in this folder/)).toBeNull();
      expect(screen.queryByText(/is running/)).toBeNull();
    });

    it("shows only the busy notice when the busy thread is the only other thread, and keeps Create project off", async () => {
      useThreadStore.setState({ runningThreadIds: new Set([SHARER.id]) });
      await openNewProject();
      await waitFor(() => expect(nameField()).toHaveValue("sqlite-wal-vs-rollback"));

      const notice = statusRegionOf(await screen.findByText("“Branch: WAL checkpoint tuning” is running"));
      expect(notice).toHaveTextContent("“Branch: WAL checkpoint tuning” is running");
      expect(notice).toHaveTextContent("It works in this folder, so it moves with the new project. You can move once it stops.");
      expect(screen.queryByText(/other thread works in this folder/)).toBeNull();
      expect(createButton()).toBeDisabled();

      act(() => useThreadStore.setState({ runningThreadIds: new Set() }));
      expect(await screen.findByText("1 other thread works in this folder and moves with it")).toBeVisible();
      expect(createButton()).toBeEnabled();
    });

    it("shows both notices when a busy thread is not the only one", async () => {
      vi.mocked(mockTransport.readThreadMovePreflight).mockResolvedValue(preflight([SHARER.title, "Compare checkpoint modes"]));
      useThreadStore.setState({ runningThreadIds: new Set([SHARER.id]) });
      await openNewProject();

      expect(await screen.findByText("2 other threads work in this folder and move with it")).toBeVisible();
      expect(screen.getByText("“Branch: WAL checkpoint tuning” is running")).toBeVisible();
    });

    it("shows the server's busy refusal even when nothing in the stores says a thread is busy", async () => {
      vi.mocked(mockTransport.createProjectFromFolder).mockResolvedValueOnce({ status: "busy", threadId: SHARER.id, reason: "background" });
      const user = await openNewProject();
      await waitFor(() => expect(nameField()).toHaveValue("sqlite-wal-vs-rollback"));

      await user.click(createButton());

      expect(await screen.findByText("“Branch: WAL checkpoint tuning” has work running in the background")).toBeVisible();
      expect(screen.getByText(/You can move once that work stops\./)).toBeVisible();
    });
  });

  describe("destination", () => {
    it("offers the new project row under a divider with its hint, beside the projects", async () => {
      const user = await openDialog();

      await user.click(screen.getByTestId("new-thread-project-slot"));

      expect(await screen.findByRole("option", { name: "alpha" })).toBeVisible();
      const row = screen.getByRole("button", { name: /^New project from this folder/ });
      expect(row).not.toHaveAttribute("aria-current");
      expect(within(row).getByText("Keeps the files")).toBeVisible();
    });

    it("drops the hint and shows a check once the row is the choice", async () => {
      const user = await openNewProject();

      await user.click(screen.getByTestId("new-thread-project-slot"));

      const row = await screen.findByRole("button", { name: "New project from this folder" });
      expect(row).toHaveAttribute("aria-current", "true");
      expect(screen.queryByText("Keeps the files")).toBeNull();
    });

    it("opens on a new project when there are no projects, and the chooser holds only that row", async () => {
      seed([HIDDEN]);
      const user = await openDialog();

      expect(screen.getByRole("heading", { name: "Move to a new project" })).toBeVisible();
      await user.click(screen.getByTestId("new-thread-project-slot"));

      const chooser = await screen.findByRole("dialog", { name: "Choose project" });
      expect(within(chooser).getAllByRole("button")).toHaveLength(1);
      expect(within(chooser).getByRole("button", { name: "New project from this folder" })).toHaveAttribute("aria-current", "true");
      expect(within(chooser).queryByPlaceholderText("Search projects")).toBeNull();
      expect(within(chooser).queryByText("Keeps the files")).toBeNull();
    });

    it("leaves the form for a project the user picks instead, and the footer says Move thread", async () => {
      const user = await openNewProject();

      await user.click(screen.getByTestId("new-thread-project-slot"));
      await user.click(await screen.findByRole("option", { name: "alpha" }));

      expect(screen.getByRole("heading", { name: "Move to alpha" })).toBeVisible();
      expect(screen.queryByRole("textbox", { name: "Name" })).toBeNull();
      expect(screen.getByRole("button", { name: "Move thread" })).toBeVisible();
    });
  });

  describe("opening", () => {
    it("focuses Name when there are no projects, because the form is the only task", async () => {
      seed([HIDDEN]);
      await openDialog();

      await waitFor(() => expect(nameField()).toHaveFocus());
      expect(screen.queryByRole("tooltip")).toBeNull();
    });

    it("keeps focus off the project slot, so no ring is drawn and no tooltip opens over the thread title", async () => {
      await openDialog();

      await waitFor(() => expect(screen.getByRole("dialog", { name: /^Move to / })).toHaveFocus());
      expect(screen.getByTestId("new-thread-project-slot")).not.toHaveFocus();
      expect(screen.queryByRole("tooltip")).toBeNull();
    });
  });

  describe("a move that does not finish cleanly", () => {
    it("names the project it could not move the folder to, not the Location, says where the files are, and Try again sends the request again", async () => {
      const user = await openNewProject();
      await waitFor(() => expect(nameField()).toHaveValue("sqlite-wal-vs-rollback"));
      await retype(user, nameField(), "wal-notes");
      await startMove(user);

      push(frame(2, { status: "failed", error: "EBUSY: resource busy or locked, rename 'a'", cause: { kind: "in-use" }, copy: null }));

      const alert = await screen.findByRole("alert");
      expect(within(alert).getByText("Couldn't move the folder to wal-notes")).toBeVisible();
      expect(alert).not.toHaveTextContent("~/src");
      expect(alert).toHaveTextContent("A file in the old folder is in use. Close any app using it, then try again.");
      expect(alert).not.toHaveTextContent("Nothing changed");
      expect(screen.queryByText("EBUSY: resource busy or locked, rename 'a'")).toBeNull();
      await user.click(within(alert).getByRole("button", { name: "Details" }));
      expect(screen.getByText("EBUSY: resource busy or locked, rename 'a'")).toBeVisible();

      expect(createButton()).toHaveTextContent("Try again");
      expect(screen.getByRole("button", { name: "Cancel" })).toBeEnabled();
      await startMove(user);
      expect(mockTransport.createProjectFromFolder).toHaveBeenCalledTimes(2);
    });

    it("does not say where the files are when the request never answered", async () => {
      vi.mocked(mockTransport.createProjectFromFolder).mockRejectedValueOnce(new Error("socket closed"));
      const user = await openNewProject();
      await waitFor(() => expect(nameField()).toHaveValue("sqlite-wal-vs-rollback"));

      await user.click(createButton());

      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent("Couldn't confirm the move");
      expect(alert).toHaveTextContent("The threads stay in No project here until Mcode hears how the move ended.");
      expect(alert).not.toHaveTextContent("Your files are still");
      expect(alert).not.toHaveTextContent("Nothing changed");
    });

    it("says where the files are when the rollback itself failed, and offers no Try again", async () => {
      const user = await openNewProject();
      await waitFor(() => expect(nameField()).toHaveValue("sqlite-wal-vs-rollback"));
      await startMove(user);

      push(frame(3, { status: "rollback-pending", error: "EPERM: operation not permitted", markerPath: "/home/.mcode/no-project/a/.mcode-move.json", cause: { kind: "permission" }, copyPath: null }));

      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent("Mcode couldn't put the folder back. Your files are in /home/.mcode/no-project/a.");
      expect(alert).toHaveTextContent("The threads in this folder can't run until Mcode finishes. It tries again when it restarts.");
      expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Create project" })).toBeNull();
      expect(screen.queryByRole("textbox", { name: "Name" })).toBeNull();
      await user.click(within(alert).getByRole("button", { name: "Details" }));
      expect(screen.getByText("EPERM: operation not permitted")).toBeVisible();
    });
  });

  describe("a failure's typed cause", () => {
    async function reachFailure(failure: WorkspaceMoveFrame, sharerTitles: readonly string[] = [SHARER.title]): Promise<UserEvent> {
      vi.mocked(mockTransport.readThreadMovePreflight).mockResolvedValue(preflight(sharerTitles));
      const user = await openNewProject();
      await waitFor(() => expect(nameField()).toHaveValue("sqlite-wal-vs-rollback"));
      await startMove(user);
      push(failure);
      await screen.findByRole("alert");
      return user;
    }

    const permissionFrame = () => frame(2, { status: "failed", error: "EPERM: operation not permitted, lstat '~/src'", cause: { kind: "permission" }, copy: null });

    it("words a refused write from its cause, puts the error on Location under the field, and keeps the raw error behind its disclosure", async () => {
      const user = await reachFailure(permissionFrame());

      const alert = screen.getByRole("alert");
      expect(within(alert).getByText("Permission denied")).toBeVisible();
      expect(within(alert).getByText("Choose a location you can write to.")).toBeVisible();
      expect(alert).toHaveTextContent("Your files are still in the old folder.");
      expect(alert).not.toHaveTextContent("Nothing changed");
      expect(alert).not.toHaveTextContent("Close any app");
      expect(locationField()).toHaveAttribute("aria-invalid", "true");
      expect(locationField()).toHaveAccessibleDescription(expect.stringContaining("Permission denied"));
      expect(nameField()).not.toHaveAttribute("aria-invalid");
      expect(locationField().compareDocumentPosition(alert) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      await user.click(within(alert).getByRole("button", { name: "Details" }));
      expect(screen.getByText("EPERM: operation not permitted, lstat '~/src'")).toBeVisible();
    });

    it("says the thread stays in No project, in the singular, when it is the only one in the folder and the request never answered", async () => {
      vi.mocked(mockTransport.readThreadMovePreflight).mockResolvedValue(preflight([]));
      vi.mocked(mockTransport.createProjectFromFolder).mockRejectedValueOnce(new Error("socket closed"));
      const user = await openNewProject();
      await waitFor(() => expect(nameField()).toHaveValue("sqlite-wal-vs-rollback"));

      await user.click(createButton());

      expect(await screen.findByRole("alert")).toHaveTextContent("The thread stays in No project here until Mcode hears how the move ended.");
    });

    it("words a full drive that stopped the move before any copy from its cause, and marks Location", async () => {
      await reachFailure(frame(2, { status: "failed", error: "ENOSPC: no space left on device", cause: { kind: "no-space", drive: "D:" }, copy: null }));

      const alert = screen.getByRole("alert");
      expect(within(alert).getByText("D: is full")).toBeVisible();
      expect(within(alert).getByText("Free up space on D:, or choose another location.")).toBeVisible();
      expect(alert).toHaveTextContent("Your files are still in the old folder.");
      expect(alert).not.toHaveTextContent("Nothing changed");
      expect(locationField()).toHaveAttribute("aria-invalid", "true");
    });

    it("words a refusal the server sent before the move began from its cause too", async () => {
      vi.mocked(mockTransport.createProjectFromFolder).mockResolvedValueOnce({ status: "failed", error: "EACCES: permission denied, stat '~/src'", cause: { kind: "permission" } });
      const user = await openNewProject();
      await waitFor(() => expect(nameField()).toHaveValue("sqlite-wal-vs-rollback"));

      await user.click(createButton());

      const alert = await screen.findByRole("alert");
      expect(within(alert).getByText("Permission denied")).toBeVisible();
      expect(within(alert).getByText("Choose a location you can write to.")).toBeVisible();
      expect(locationField()).toHaveAttribute("aria-invalid", "true");
    });

    it("keeps ticket 08's title, body and place for a file in use: no field is marked and the notice follows the form", async () => {
      await reachFailure(frame(2, { status: "failed", error: "EBUSY: resource busy or locked, rename 'a'", cause: { kind: "in-use" }, copy: null }));

      const alert = screen.getByRole("alert");
      expect(within(alert).getByText("Couldn't move the folder to sqlite-wal-vs-rollback")).toBeVisible();
      expect(alert).toHaveTextContent("A file in the old folder is in use. Close any app using it, then try again.");
      expect(locationField()).not.toHaveAttribute("aria-invalid");
      expect(nameField()).not.toHaveAttribute("aria-invalid");
      expect(locationField().compareDocumentPosition(alert) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it("does not read raw error text that mentions EPERM as a file in use when the cause is other", async () => {
      await reachFailure(frame(2, { status: "failed", error: "EPERM: operation not permitted, rename 'a'", cause: { kind: "other" }, copy: null }));

      const alert = screen.getByRole("alert");
      expect(within(alert).getByText("Couldn't move the folder to sqlite-wal-vs-rollback")).toBeVisible();
      expect(alert).toHaveTextContent("Your files are still in the old folder. Try again in a moment.");
      expect(alert).not.toHaveTextContent("Close any app");
      expect(locationField()).not.toHaveAttribute("aria-invalid");
    });

    it("goes back to the form when Location changes", async () => {
      const user = await reachFailure(permissionFrame());
      expect(createButton()).toHaveTextContent("Try again");

      await retype(user, locationField(), "~/work");

      expect(screen.queryByRole("alert")).toBeNull();
      expect(locationField()).not.toHaveAttribute("aria-invalid");
      expect(createButton()).toHaveTextContent("Create project");
      expect(createButton()).toBeEnabled();
    });

    it("goes back to the form when Name changes, whatever the failure was", async () => {
      const user = await reachFailure(frame(2, { status: "failed", error: "EBUSY: locked", cause: { kind: "in-use" }, copy: null }));

      await user.type(nameField(), "-2");

      expect(screen.queryByRole("alert")).toBeNull();
      expect(createButton()).toHaveTextContent("Create project");
    });

    it("sends the request again for a Try again that changes nothing", async () => {
      const user = await reachFailure(permissionFrame());

      await startMove(user);

      expect(mockTransport.createProjectFromFolder).toHaveBeenCalledTimes(2);
      expect(movingStatus()).toBeVisible();
    });
  });

  describe("following the move", () => {
    it("shows the terminal result of a move that completed between the thread lookup and the subscription", async () => {
      vi.mocked(mockTransport.readWorkspaceMoveStatus).mockImplementation(async (input) => {
        if ("threadId" in input) return frame(1);
        return frame(4, FAILED_RESULT);
      });

      await openDialog();

      expect(await screen.findByText(MOVE_FAILED)).toBeVisible();
      expect(mockTransport.readWorkspaceMoveStatus).toHaveBeenNthCalledWith(1, { threadId: THREAD.id });
      expect(mockTransport.readWorkspaceMoveStatus).toHaveBeenNthCalledWith(2, { operationId: OPERATION });
    });

    it("opens on the moving status for a thread whose move is still running", async () => {
      vi.mocked(mockTransport.readWorkspaceMoveStatus).mockResolvedValue(frame(1));

      await openDialog();

      expect(await screen.findByText("Moving the thread")).toBeVisible();
      expect(screen.getByRole("heading", { name: "Move to a new project" })).toBeVisible();
      expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
    });

    it("keeps Create project off until the look for a running move ends, then follows that move to its result", async () => {
      // The look is held rather than slept on, so the test decides when it ends.
      let endLookup: (found: WorkspaceMoveFrame) => void = () => {};
      vi.mocked(mockTransport.readWorkspaceMoveStatus).mockImplementation((input) =>
        "threadId" in input ? new Promise((resolve) => { endLookup = resolve; }) : Promise.resolve(frame(1)));
      const user = await openNewProject();
      await waitFor(() => expect(nameField()).toHaveValue("sqlite-wal-vs-rollback"));

      expect(createButton()).toBeDisabled();
      await user.click(createButton());
      expect(mockTransport.createProjectFromFolder).not.toHaveBeenCalled();

      await act(async () => endLookup(frame(1)));
      expect(movingStatus()).toBeVisible();
      push(frame(2, { status: "failed", error: "EBUSY: resource busy or locked, rename 'a'", cause: { kind: "in-use" }, copy: null }));

      expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't move the folder to sqlite-wal-vs-rollback");
      expect(mockTransport.createProjectFromFolder).not.toHaveBeenCalled();
    });

    it("keeps Create project disabled after an unreadable lookup and follows the running move on Retry", async () => {
      const read = vi.mocked(mockTransport.readWorkspaceMoveStatus);
      const error = new Error("socket closed");
      let failFirstRead = () => {};
      read.mockImplementationOnce(() => new Promise((_resolve, reject) => {
        failFirstRead = () => reject(error);
      })).mockRejectedValueOnce(error).mockRejectedValueOnce(error).mockResolvedValue(frame(1));
      await openNewProject();
      await waitFor(() => expect(nameField()).toHaveValue("sqlite-wal-vs-rollback"));

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        await act(async () => {
          failFirstRead();
          await vi.advanceTimersByTimeAsync(1_500);
        });
        expect(createButton()).toBeDisabled();
        expect(read.mock.calls).toEqual(Array.from({ length: 3 }, () => [{ threadId: THREAD.id }]));
        expect(screen.getByText("Couldn't check this thread's folder")).toBeVisible();
        await act(async () => { screen.getByRole("button", { name: "Retry" }).click(); });
        expect(movingStatus()).toBeVisible();
      } finally {
        vi.useRealTimers();
      }

      push(frame(2, FAILED_RESULT));
      expect(await screen.findByText(MOVE_FAILED)).toBeVisible();
      expect(mockTransport.createProjectFromFolder).not.toHaveBeenCalled();
    });

    it("keeps the newer result when an older status read lands after a pushed frame", async () => {
      let answerStatus: (read: WorkspaceMoveFrame) => void = () => {};
      const user = await openNewProject();
      await waitFor(() => expect(nameField()).toHaveValue("sqlite-wal-vs-rollback"));
      vi.mocked(mockTransport.readWorkspaceMoveStatus).mockImplementation((input) =>
        "operationId" in input ? new Promise((resolve) => { answerStatus = resolve; }) : Promise.resolve(null));
      vi.mocked(mockTransport.createProjectFromFolder).mockResolvedValueOnce({ operationId: OPERATION });
      await user.click(createButton());
      await waitFor(() => expect(mockTransport.readWorkspaceMoveStatus).toHaveBeenCalledWith({ operationId: OPERATION }));

      push(frame(3, { status: "failed", error: "EBUSY: locked", cause: { kind: "other" }, copy: null }));
      await act(async () => answerStatus(frame(1)));

      expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't move the folder to sqlite-wal-vs-rollback");
      expect(screen.queryByText("Moving the thread")).toBeNull();
    });

    describe("when the status read fails", () => {
      async function startWithFailingStatusRead(readOutcomes: readonly (WorkspaceMoveFrame | Error)[]): Promise<void> {
        await openNewProject();
        await waitFor(() => expect(nameField()).toHaveValue("sqlite-wal-vs-rollback"));
        const outcomes = [...readOutcomes];
        vi.mocked(mockTransport.readWorkspaceMoveStatus).mockImplementation(async (input) => {
          if ("threadId" in input) return null;
          const next = outcomes.shift() ?? new Error("socket closed");
          if (next instanceof Error) throw next;
          return next;
        });
        vi.mocked(mockTransport.createProjectFromFolder).mockResolvedValueOnce({ operationId: OPERATION });
        // The backoff is real timer work, so only timeouts are faked and the click goes straight to the DOM.
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        await act(async () => { createButton().click(); });
      }

      const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(10_000); });

      afterEach(() => {
        vi.useRealTimers();
      });

      it("ends the moving status with the sidebar notice and an enabled Close once every read has failed", async () => {
        await startWithFailingStatusRead([]);
        expect(movingStatus()).toBeVisible();

        await settle();

        expect(screen.getByRole("alert")).toHaveTextContent("Couldn't get the result of the move");
        expect(screen.getByText("Check the sidebar to see where the thread is.")).toBeVisible();
        expect(screen.queryByText("Moving the thread")).toBeNull();
        expect(screen.getByRole("button", { name: "Close" })).toBeEnabled();
        expect(screen.getByRole("button", { name: "Close dialog" })).toBeEnabled();
        expect(vi.mocked(mockTransport.readWorkspaceMoveStatus).mock.calls.filter(([input]) => "operationId" in input)).toHaveLength(3);
        expect(mockTransport.createProjectFromFolder).toHaveBeenCalledTimes(1);
      });

      it("shows the terminal frame that arrives after all reads fail", async () => {
        await startWithFailingStatusRead([]);
        await settle();
        expect(screen.getByRole("alert")).toHaveTextContent("Couldn't get the result of the move");
        expect(screen.getByRole("button", { name: "Close" })).toBeEnabled();

        push(frame(4, FAILED_RESULT));
        vi.useRealTimers();
        expect(await screen.findByText(MOVE_FAILED)).toBeVisible();
      });

      it("reads the result on reconnect after all reads fail", async () => {
        await startWithFailingStatusRead([]);
        await settle();
        expect(screen.getByRole("alert")).toHaveTextContent("Couldn't get the result of the move");
        const previousStatus = useConnectionStore.getState().status;
        const read = vi.mocked(mockTransport.readWorkspaceMoveStatus);
        let finishRead: (result: WorkspaceMoveFrame) => void = () => {};
        read.mockImplementationOnce(() => new Promise((resolve) => { finishRead = resolve; }));

        try {
          await act(async () => {
            useConnectionStore.setState({ status: "connecting" });
            useConnectionStore.setState({ status: "connected" });
          });
          expect(read.mock.calls.filter(([input]) => "operationId" in input)).toHaveLength(4);
          await act(async () => finishRead(frame(4, FAILED_RESULT)));
          vi.useRealTimers();
          expect(await screen.findByText(MOVE_FAILED)).toBeVisible();
        } finally {
          act(() => useConnectionStore.setState({ status: previousStatus }));
        }
      });

      it("restores copy progress when a reconnect returns the same revision after three failed reads", async () => {
        const inProgress = copyingFrame(7, 10);
        await startWithFailingStatusRead([inProgress]);
        expect(screen.getByRole("progressbar", { name: "Copying files" })).toHaveAttribute("aria-valuenow", "20");

        const previousStatus = useConnectionStore.getState().status;
        const read = vi.mocked(mockTransport.readWorkspaceMoveStatus);
        const readsBeforeReconnect = read.mock.calls.length;
        const reconnect = () => act(async () => {
          useConnectionStore.setState({ status: "reconnecting" });
          useConnectionStore.setState({ status: "connected" });
        });

        try {
          await reconnect();
          await settle();
          expect(read.mock.calls.slice(readsBeforeReconnect)).toEqual([
            [{ operationId: OPERATION }], [{ operationId: OPERATION }], [{ operationId: OPERATION }],
          ]);
          expect(screen.getByRole("alert")).toHaveTextContent("Couldn't get the result of the move");
          expect(screen.queryByRole("progressbar", { name: "Copying files" })).toBeNull();

          read.mockResolvedValueOnce(inProgress);
          await reconnect();
          expect(screen.queryByText(/Couldn't get the result of the move/)).toBeNull();
          expect(screen.getByRole("progressbar", { name: "Copying files" })).toHaveAttribute("aria-valuenow", "20");
        } finally {
          act(() => useConnectionStore.setState({ status: previousStatus }));
        }
      });

      it("shows the real result when a later read succeeds", async () => {
        await startWithFailingStatusRead([new Error("socket closed"), frame(4, FAILED_RESULT)]);

        await settle();

        expect(screen.getByText(MOVE_FAILED)).toBeVisible();
        expect(screen.queryByText(/Couldn't get the result of the move/)).toBeNull();
      });

      it("keeps following the move when a frame arrived, because the pushes work", async () => {
        await startWithFailingStatusRead([]);
        push(frame(2));

        await settle();

        expect(movingStatus()).toBeVisible();
        expect(screen.queryByText(/Couldn't get the result of the move/)).toBeNull();
      });
    });

    it("ignores frames of another operation", async () => {
      const user = await openNewProject();
      await waitFor(() => expect(nameField()).toHaveValue("sqlite-wal-vs-rollback"));
      await startMove(user);

      act(() => pushEmitter.emit("workspace.move.progress", { ...frame(9, { status: "created", workspaceId: "ws-other" }), operationId: "op-other" }));

      expect(movingStatus()).toBeVisible();
      expect(screen.getByRole("dialog", { name: /^Move to / })).toBeVisible();
    });
  });

  describe("copying to another drive", () => {
    const copyBar = () => screen.getByRole("progressbar", { name: "Copying files" });

    it("shows the percentage each frame reports, and changes only when a frame arrives", async () => {
      const user = await openNewProject();
      await waitFor(() => expect(nameField()).toHaveValue("sqlite-wal-vs-rollback"));
      await startMove(user);

      push(copyingFrame(2, 12));
      expect(copyBar()).toHaveAttribute("aria-valuenow", "25");
      expect(copyBar()).toHaveAttribute("aria-valuetext", "25%");
      expect(screen.getByText("Copying files")).toBeVisible();
      expect(screen.getByText("25%")).toBeVisible();
      expect(screen.queryByText(/ MB/)).toBeNull();
      expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
      expect(screen.queryByRole("button", { name: /^(Create project|Try again|Moving…)$/ })).toBeNull();

      vi.useFakeTimers();
      await vi.advanceTimersByTimeAsync(10_000);
      vi.useRealTimers();
      expect(copyBar()).toHaveAttribute("aria-valuenow", "25");

      push(copyingFrame(3, 31));
      expect(copyBar()).toHaveAttribute("aria-valuenow", "64");
      expect(screen.getByText("64%")).toBeVisible();

      push(copyingFrame(2, 5));
      expect(copyBar()).toHaveAttribute("aria-valuenow", "64");
    });

    it("names the drive the files are going to when the location starts with one", async () => {
      const user = await openNewProject();
      await waitFor(() => expect(nameField()).toHaveValue("sqlite-wal-vs-rollback"));
      await retype(user, locationField(), "d:\\projects");
      await startMove(user);

      push(copyingFrame(2, 12));

      expect(screen.getByText("Copying to D:")).toBeVisible();
      expect(screen.getByRole("progressbar", { name: "Copying to D:" })).toHaveAttribute("aria-valuenow", "25");
      expect(screen.queryByText("Copying files")).toBeNull();
    });

    it("announces the copy, then the thread's move, in one status region while focus stays in the dialog", async () => {
      const user = await openNewProject();
      await waitFor(() => expect(nameField()).toHaveValue("sqlite-wal-vs-rollback"));
      await retype(user, locationField(), "d:\\projects");
      await startMove(user);
      push(copyingFrame(2, 12));

      const region = statusRegionOf(screen.getByText("Copying to D:"));
      expect(region).toHaveTextContent("Copying to D:");
      expect(await screen.findByRole("dialog")).toContainElement(document.activeElement as HTMLElement);

      push(copyingFrame(3, 48));

      expect(region).toBeInTheDocument();
      expect(region).toHaveTextContent("Moving the thread");
      expect(region).not.toHaveTextContent("Copying to D:");
      expect(await screen.findByRole("dialog")).toContainElement(document.activeElement as HTMLElement);
    });

    it("shows no bar for a move on the same drive, which only renames", async () => {
      const user = await openNewProject();
      await waitFor(() => expect(nameField()).toHaveValue("sqlite-wal-vs-rollback"));
      await startMove(user);

      push(frame(2));
      push({ ...frame(3), phase: "converted" });

      expect(screen.queryByRole("progressbar")).toBeNull();
      expect(movingStatus()).toBeVisible();
      expect(screen.queryByRole("button", { name: /^(Create project|Try again|Moving…|Cancel)$/ })).toBeNull();
    });

    it("swaps the bar for the thread-moving status once the files are across, and keeps it while the copy is published and the project converted", async () => {
      const user = await openNewProject();
      await waitFor(() => expect(nameField()).toHaveValue("sqlite-wal-vs-rollback"));
      await startMove(user);
      push(copyingFrame(2, 47));
      expect(copyBar()).toHaveAttribute("aria-valuenow", "97");

      push(copyingFrame(3, 48));
      push({ ...copyingFrame(4, 48), phase: "published" });
      push({ ...copyingFrame(5, 48), phase: "converted" });

      expect(screen.queryByRole("progressbar")).toBeNull();
      expect(movingStatus()).toBeVisible();
      expect(screen.queryByText(/^Copying/)).toBeNull();
    });

    it("shows the progress a status read reports when the subscription started after the first frames", async () => {
      vi.mocked(mockTransport.readWorkspaceMoveStatus).mockImplementation(async (input) => ("operationId" in input ? copyingFrame(7, 40) : null));
      const user = await openNewProject();
      await waitFor(() => expect(nameField()).toHaveValue("sqlite-wal-vs-rollback"));

      await startMove(user);

      expect(await screen.findByRole("progressbar", { name: "Copying files" })).toHaveAttribute("aria-valuenow", "83");
    });

    it("shows the failure, not the bar, when the move ends between the subscription and the status read", async () => {
      let answerStatus: (read: WorkspaceMoveFrame) => void = () => {};
      const user = await openNewProject();
      await waitFor(() => expect(nameField()).toHaveValue("sqlite-wal-vs-rollback"));
      vi.mocked(mockTransport.readWorkspaceMoveStatus).mockImplementation((input) =>
        "operationId" in input ? new Promise((resolve) => { answerStatus = resolve; }) : Promise.resolve(null));
      vi.mocked(mockTransport.createProjectFromFolder).mockResolvedValueOnce({ operationId: OPERATION });
      await user.click(createButton());
      await waitFor(() => expect(mockTransport.readWorkspaceMoveStatus).toHaveBeenCalledWith({ operationId: OPERATION }));

      push(copyFailedFrame(9));
      await act(async () => answerStatus(copyingFrame(4, 30)));

      expect(await screen.findByRole("alert")).toHaveTextContent("D: is full");
      expect(screen.queryByRole("progressbar")).toBeNull();
    });

    it("opens on the copy's current progress for a thread whose copy is running, and follows it on", async () => {
      vi.mocked(mockTransport.readWorkspaceMoveStatus).mockImplementation(async (input) =>
        "threadId" in input ? copyingFrame(3, 20) : copyingFrame(4, 35));

      await openDialog();

      await waitFor(() => expect(copyBar()).toHaveAttribute("aria-valuenow", "72"));
      expect(screen.getByText("Copying files")).toBeVisible();
      expect(mockTransport.readWorkspaceMoveStatus).toHaveBeenNthCalledWith(1, { threadId: THREAD.id });
      expect(mockTransport.readWorkspaceMoveStatus).toHaveBeenNthCalledWith(2, { operationId: OPERATION });

      push(copyingFrame(5, 44));
      expect(copyBar()).toHaveAttribute("aria-valuenow", "91");
    });

    it("shows the failure of a copy that ended between the lookup by thread and the subscription", async () => {
      vi.mocked(mockTransport.readWorkspaceMoveStatus).mockImplementation(async (input) =>
        "threadId" in input ? copyingFrame(3, 20) : copyFailedFrame(6));

      await openDialog();

      expect(await screen.findByRole("alert")).toHaveTextContent("D: is full");
      expect(screen.queryByRole("progressbar")).toBeNull();
      expect(createButton()).toHaveTextContent("Try again");
    });

    it("reads the status again after a reconnect, so a move that ended while the socket was down does not keep showing the copy", async () => {
      useConnectionStore.setState({ status: "connected" });
      const user = await openNewProject();
      await waitFor(() => expect(nameField()).toHaveValue("sqlite-wal-vs-rollback"));
      await startMove(user);
      push(copyingFrame(2, 10));
      expect(copyBar()).toHaveAttribute("aria-valuenow", "20");
      vi.mocked(mockTransport.readWorkspaceMoveStatus).mockResolvedValue(copyFailedFrame(8));

      act(() => useConnectionStore.setState({ status: "reconnecting" }));
      expect(screen.getByRole("progressbar")).toBeVisible();
      act(() => useConnectionStore.setState({ status: "connected" }));

      expect(await screen.findByRole("alert")).toHaveTextContent("D: is full");
      expect(screen.queryByRole("progressbar")).toBeNull();
      expect(mockTransport.readWorkspaceMoveStatus).toHaveBeenLastCalledWith({ operationId: OPERATION });
    });

    describe("a failed copy", () => {
      async function reachCopyFailure(failure: WorkspaceMoveFrame): Promise<UserEvent> {
        const user = await openNewProject();
        await waitFor(() => expect(nameField()).toHaveValue("sqlite-wal-vs-rollback"));
        await startMove(user);
        push(copyingFrame(2, 31));
        push(failure);
        await screen.findByRole("alert");
        return user;
      }

      it("puts the error on Location, with the raw error behind its disclosure and Try again ready", async () => {
        const user = await reachCopyFailure(copyFailedFrame(3));

        const alert = screen.getByRole("alert");
        expect(within(alert).getByText("D: is full")).toBeVisible();
        expect(within(alert).getByText("Free up space on D:, or choose another location.")).toBeVisible();
        expect(alert).toHaveTextContent("Your files are still in the old folder. Mcode deleted the partial copy.");
        expect(alert).not.toHaveTextContent("Nothing changed");
        expect(locationField()).toHaveAttribute("aria-invalid", "true");
        expect(locationField().compareDocumentPosition(alert) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect(screen.queryByText(/ENOSPC/)).toBeNull();
        await user.click(within(alert).getByRole("button", { name: "Details" }));
        expect(screen.getByText(/ENOSPC: no space left on device/)).toBeVisible();
        expect(createButton()).toHaveTextContent("Try again");
        expect(createButton()).toBeEnabled();
      });

      it.each([
        ["a full drive", { kind: "no-space", drive: "E:" }, "E: is full", "Free up space on E:, or choose another location."],
        ["a refused write", { kind: "permission" }, "Permission denied", "Choose a location you can write to."],
        ["any other failure", { kind: "other" }, "Couldn't copy the folder there", "Try again, or choose another location."],
      ] as const)("words %s on the Location field from its typed cause, not from the error text", async (_name, cause, title, detail) => {
        await reachCopyFailure(copyFailedFrame(3, { error: "unexpected", cause }));

        const alert = screen.getByRole("alert");
        expect(within(alert).getByText(title)).toBeVisible();
        expect(within(alert).getByText(detail)).toBeVisible();
        expect(alert).toHaveTextContent("Your files are still in the old folder. Mcode deleted the partial copy.");
        expect(locationField()).toHaveAttribute("aria-invalid", "true");
      });

      it("treats a file in use as a notice below the form, not a Location error", async () => {
        await reachCopyFailure(copyFailedFrame(3, { error: "EBUSY: resource busy or locked", cause: { kind: "in-use" } }));

        const alert = screen.getByRole("alert");
        expect(within(alert).getByText("Couldn't move the folder to sqlite-wal-vs-rollback")).toBeVisible();
        expect(within(alert).getByText("A file in the old folder is in use. Close any app using it, then try again.")).toBeVisible();
        expect(alert).toHaveTextContent("Your files are still in the old folder. Mcode deleted the partial copy.");
        expect(locationField()).not.toHaveAttribute("aria-invalid");
      });

      it("names the kept copy after a lost project name race", async () => {
        const path = "D:/projects/sqlite-wal-vs-rollback";
        await reachCopyFailure(copyFailedFrame(3, {
          cause: { kind: "other" }, error: "A project with this name already exists", copy: { kind: "kept", path },
        }));

        const alert = screen.getByRole("alert");
        expect(alert).toBeVisible();
        expect(within(alert).getByText("Your files are still in the old folder. Mcode couldn't delete the partial copy:")).toBeVisible();
        expect(pathLine(alert, path)).toBeVisible();
        expect(within(alert).getByText("Delete the partial copy to free up space.")).toBeVisible();
        expect(alert).not.toHaveTextContent("when it restarts");
      });

      it("names the staging path and explains why Mcode left the folder alone", async () => {
        const path = "D:/projects/.mcode-copy-op-1";
        await reachCopyFailure(copyFailedFrame(3, { cause: { kind: "other" }, copy: { kind: "foreign-staging", path } }));

        const alert = screen.getByRole("alert");
        expect(alert).toBeVisible();
        expect(within(alert).getByText("Your files are still in the old folder. A folder Mcode didn't create was in the way, so Mcode left it alone:")).toBeVisible();
        expect(pathLine(alert, path)).toBeVisible();
        expect(within(alert).getByText("Delete it if you don't need it.")).toBeVisible();
        expect(alert).not.toHaveTextContent("when it restarts");
      });

      it("names the blocked staging copy in the rollback notice", async () => {
        const path = "D:/projects/.mcode-copy-op-1";
        await reachCopyFailure(frame(3, {
          status: "rollback-pending", error: "EBUSY: resource busy or locked", cause: { kind: "in-use" },
          markerPath: "/home/.mcode/no-project/a/.mcode-move.json", copyPath: path,
        }));

        const alert = screen.getByRole("alert");
        expect(alert).toHaveTextContent(`Mcode couldn't remove the copy at ${path} yet. Your files are still in the old folder. The threads in this folder can't run until Mcode finishes. It tries again when it restarts.`);
        expect(alert).not.toHaveTextContent("put the folder back");
        expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
      });

      it("keeps ticket 08's layout for a failure on the same drive: Location is not in error and the notice follows the form", async () => {
        await reachCopyFailure(frame(3, { status: "failed", error: "EBUSY: resource busy or locked", cause: { kind: "in-use" }, copy: null }));

        const alert = screen.getByRole("alert");
        expect(alert).toHaveTextContent("Couldn't move the folder to sqlite-wal-vs-rollback");
        expect(alert).toHaveTextContent("A file in the old folder is in use. Close any app using it, then try again.");
        expect(alert).not.toHaveTextContent("Nothing changed");
        expect(locationField()).not.toHaveAttribute("aria-invalid");
        expect(locationField().compareDocumentPosition(alert) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      });
    });
  });

  describe("Browse", () => {
    it("opens the server's folder browser in the web app, descends into a folder, and puts the choice in Location", async () => {
      vi.mocked(mockTransport.filesystemBrowse).mockImplementation(async (path) =>
        path === "/work/clients"
          ? { path: "/work/clients", parent: "/work", entries: [{ name: "acme", isDir: true }, { name: "notes.txt", isDir: false }], requestedPath: "folder", isTooBroad: false }
          : { path: "/work", parent: "/", entries: [{ name: "clients", isDir: true }], requestedPath: "folder", isTooBroad: false });
      const user = await openNewProject();
      await waitFor(() => expect(locationField()).toHaveValue("~/src"));
      await retype(user, locationField(), "/work");

      await user.click(screen.getByRole("button", { name: "Browse…" }));
      const browser = await screen.findByRole("dialog", { name: "Choose a folder" });
      await user.click(await within(browser).findByRole("option", { name: "clients" }));
      expect(await within(browser).findByRole("option", { name: "acme" })).toBeVisible();
      expect(within(browser).queryByRole("option", { name: "notes.txt" })).toBeNull();
      await user.click(within(browser).getByRole("button", { name: "Use this folder" }));

      expect(locationField()).toHaveValue("/work/clients");
      expect(screen.queryByRole("dialog", { name: "Choose a folder" })).toBeNull();
    });

    it("opens the native folder dialog in Electron and puts the choice in Location", async () => {
      const showOpenDialog = vi.fn().mockResolvedValue("D:\\work\\clients");
      window.desktopBridge = { showOpenDialog } as unknown as typeof window.desktopBridge;
      const user = await openNewProject();
      await waitFor(() => expect(locationField()).toHaveValue("~/src"));

      await user.click(screen.getByRole("button", { name: "Browse…" }));

      await waitFor(() => expect(locationField()).toHaveValue("D:\\work\\clients"));
      expect(screen.queryByRole("dialog", { name: "Choose a folder" })).toBeNull();
      expect(mockTransport.filesystemBrowse).not.toHaveBeenCalled();
    });

    it("leaves Location alone when the native dialog is cancelled", async () => {
      window.desktopBridge = { showOpenDialog: vi.fn().mockResolvedValue(null) } as unknown as typeof window.desktopBridge;
      const user = await openNewProject();
      await waitFor(() => expect(locationField()).toHaveValue("~/src"));

      await user.click(screen.getByRole("button", { name: "Browse…" }));

      expect(locationField()).toHaveValue("~/src");
    });
  });
});
