import { createMockThread, createMockWorkspace } from "@mcode/contracts/testing";
import type { FilesystemBrowseResult, ThreadMovePreflight, ThreadMoveResult } from "@mcode/contracts/ws/methods";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockTransport } from "@/__tests__/mocks/transport";

vi.mock("@/transport", async () => ({
  ...(await vi.importActual("@/transport")),
  getTransport: () => mockTransport,
}));

import { useThreadStore } from "@/stores/threadStore";
import { useSidebarUiStore } from "../../sidebar/sidebar-ui-store";
import { useWorkspaceStore } from "../../state/workspaceStore";
import { MoveThreadDialogHost } from "../MoveThreadDialog";
import { closeMoveThreadDialog, openMoveThreadDialog } from "../move-thread-store";

const ALPHA = createMockWorkspace({ id: "ws-alpha", name: "alpha", path: "/work/alpha", is_git_repo: false });
const BETA = createMockWorkspace({ id: "ws-beta", name: "beta", path: "/work/beta", is_git_repo: false });
const HIDDEN = createMockWorkspace({ id: "ws-hidden", name: "No project", path: "/home/.mcode/no-project/a", kind: "no_project", is_git_repo: false });
const THREAD = createMockThread({ id: "t-1", title: "SQLite WAL vs rollback journal", workspace_id: HIDDEN.id });
const SUGGESTED_NAME = "sqlite-wal-vs-rollback";

function preflight(defaultLocation: string | null): ThreadMovePreflight {
  return {
    hasFiles: true,
    otherThreadsInFolder: { count: 0, titles: [] },
    deadline: new Date(2026, 11, 3, 12).toISOString(),
    suggestedName: SUGGESTED_NAME,
    ...(defaultLocation === null ? {} : { defaultLocation }),
  };
}

function homeListing(entries: readonly string[] = ["src", "notes"]): FilesystemBrowseResult {
  return { path: "/home/chuk/", parent: "/home", entries: entries.map((name) => ({ name, isDir: true })), requestedPath: "folder", isTooBroad: false };
}

function seed(): void {
  useWorkspaceStore.setState({
    workspaces: [ALPHA, BETA, HIDDEN],
    workspacesLoaded: true,
    threads: [THREAD],
    activeThreadId: THREAD.id,
    activeWorkspaceId: HIDDEN.id,
    pendingNewThread: false,
  });
}

const dialog = () => screen.findByRole("dialog", { name: "Move to project" });
const option = (name: string | RegExp) => screen.findByRole("option", { name });
const noOption = (name: RegExp) => expect(screen.queryByRole("option", { name })).toBeNull();

/** Each key hint under the list as the user reads it: its keys, then its label. */
async function footerHints(): Promise<string[]> {
  const footer = (await dialog()).querySelector('[data-slot="palette-footer"]');
  return Array.from(footer?.children ?? []).map((hint) => hint.textContent ?? "");
}

const FOLDER_TAKEN: Awaited<ReturnType<typeof mockTransport.createProjectFromFolder>> = {
  status: "failed",
  error: "Project destination already exists",
  cause: { kind: "other" },
};

async function openDialog(droppedOn: string | null = null): Promise<UserEvent> {
  const user = userEvent.setup();
  render(<MoveThreadDialogHost />);
  act(() => openMoveThreadDialog(THREAD.id, droppedOn));
  await dialog();
  return user;
}

async function openNewProject(): Promise<UserEvent> {
  const user = await openDialog();
  await user.click(await option("New project"));
  await screen.findByLabelText("Project name");
  return user;
}

describe("MoveThreadDialog", () => {
  beforeEach(() => {
    // cmdk scrolls the highlighted row into view, which jsdom does not implement.
    Element.prototype.scrollIntoView = () => {};
    seed();
    vi.mocked(mockTransport.moveThreadToProject).mockReset().mockResolvedValue({ status: "moved", thread: { ...THREAD, workspace_id: ALPHA.id } });
    vi.mocked(mockTransport.readThreadMovePreflight).mockReset().mockResolvedValue(preflight("~/src"));
    vi.mocked(mockTransport.createProjectFromFolder).mockReset();
    vi.mocked(mockTransport.readWorkspaceMoveStatus).mockReset().mockResolvedValue(null);
    vi.mocked(mockTransport.filesystemBrowse).mockReset().mockResolvedValue(homeListing());
    useThreadStore.setState({ runningThreadIds: new Set() });
    useSidebarUiStore.setState({ expandedProjects: new Set() });
  });

  afterEach(() => {
    cleanup();
    closeMoveThreadDialog();
    useThreadStore.setState({ runningThreadIds: new Set() });
    useWorkspaceStore.setState({ workspaces: [], threads: [], activeThreadId: null, activeWorkspaceId: null });
  });

  describe("steps", () => {
    it("offers no move until a project is chosen, and the move is one Enter after it", async () => {
      const user = await openDialog();

      await option("alpha");
      noOption(/^Move to /);
      expect(mockTransport.moveThreadToProject).not.toHaveBeenCalled();

      await user.click(await option("alpha"));
      await option("Move to alpha");
      expect(mockTransport.moveThreadToProject).not.toHaveBeenCalled();
      await user.keyboard("{Enter}");

      await waitFor(() => expect(mockTransport.moveThreadToProject).toHaveBeenCalledExactlyOnceWith({ threadId: THREAD.id, workspaceId: ALPHA.id, target: { kind: "local" } }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(useSidebarUiStore.getState().expandedProjects.has(ALPHA.id)).toBe(true);
    });

    it("walks back one view on Esc, and closes only from the first view", async () => {
      const user = await openDialog();
      await user.click(await option("alpha"));
      await option("Move to alpha");

      await user.keyboard("{Escape}");

      await option("beta");
      expect(await screen.findByRole("dialog", { name: "Move to project" })).toBeVisible();

      await user.keyboard("{Escape}");

      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    });

    it("steps back with the back arrow as it does with Esc, and the first view has none", async () => {
      const user = await openDialog();
      expect(screen.queryByRole("button", { name: "Back" })).toBeNull();

      await user.click(await option("alpha"));
      await user.click(await screen.findByRole("button", { name: "Back" }));

      await option("beta");
      expect(screen.queryByRole("button", { name: "Back" })).toBeNull();
    });

    it("names the job on the top line, and the new project's job once that row is chosen", async () => {
      const user = await openDialog();
      const open = await dialog();
      expect(within(open).getByText("Move to a project")).toBeVisible();
      expect(open).toHaveTextContent("SQLite WAL vs rollback journal");

      await user.click(await option("New project"));

      expect(within(open).getByText("Move to a new project")).toBeVisible();
      expect(within(open).queryByText("Move to a project")).toBeNull();
    });

    it("opens a dropped thread straight on the project's view, one step back from the list", async () => {
      const user = await openDialog(BETA.id);

      await option("Move to beta");
      noOption(/^alpha$/);

      await user.keyboard("{Escape}");

      await option("alpha");
      expect(await screen.findByRole("dialog", { name: "Move to project" })).toBeVisible();
    });

    it("opens on the project list when the drop named something that is not a project", async () => {
      await openDialog(HIDDEN.id);

      await option("alpha");
      noOption(/^Move to /);
    });
  });

  describe("the thread's old folder", () => {
    const REMOVAL_NOTE = /^Old folder deleted after (3 Dec|Dec 3)$/;

    it("says when the old folder is deleted once a project is chosen, and not on the list before", async () => {
      const user = await openDialog();
      await option("alpha");
      expect(screen.queryByText(/^Old folder deleted/)).toBeNull();

      await user.click(await option("alpha"));

      expect(await screen.findByText(REMOVAL_NOTE)).toBeVisible();
    });

    it("says it is deleted once unused while another thread still works in the folder", async () => {
      vi.mocked(mockTransport.readThreadMovePreflight).mockResolvedValue({ ...preflight("~/src"), otherThreadsInFolder: { count: 1, titles: ["A fork"] } });
      await openDialog(ALPHA.id);

      expect(await screen.findByText("Old folder deleted once unused")).toBeVisible();
    });

    it("says nothing when the old folder holds no files", async () => {
      vi.mocked(mockTransport.readThreadMovePreflight).mockResolvedValue({ ...preflight("~/src"), hasFiles: false });
      await openDialog(ALPHA.id);

      await option("Move to alpha");
      await waitFor(() => expect(mockTransport.readThreadMovePreflight).toHaveBeenCalled());
      expect(screen.queryByText(/^Old folder deleted/)).toBeNull();
    });

    it("keeps the note under a failure the user can retry, since the row still moves", async () => {
      vi.mocked(mockTransport.moveThreadToProject).mockResolvedValueOnce({ status: "failed", cause: "other", error: "write failed" });
      const user = await openDialog(ALPHA.id);
      await screen.findByText(REMOVAL_NOTE);

      await user.keyboard("{Enter}");

      expect(await screen.findByRole("alert")).toHaveTextContent("Try again in a moment.");
      expect(screen.getByText(REMOVAL_NOTE)).toBeVisible();
      expect(await option("Move to alpha")).not.toHaveAttribute("aria-disabled", "true");
    });
  });

  describe("the check of the thread's folder", () => {
    it("starts no move while the check is pending, and the same row moves once it ends", async () => {
      let finish: (read: ThreadMovePreflight) => void = () => {};
      vi.mocked(mockTransport.readThreadMovePreflight).mockReturnValue(new Promise((resolve) => { finish = resolve; }));
      const user = await openDialog(ALPHA.id);
      await option("Move to alpha");

      await user.keyboard("{Enter}");
      expect(mockTransport.moveThreadToProject).not.toHaveBeenCalled();

      await act(async () => finish(preflight("~/src")));
      await screen.findByText(/^Old folder deleted/);
      await user.keyboard("{Enter}");

      await waitFor(() => expect(mockTransport.moveThreadToProject).toHaveBeenCalledTimes(1));
    });

    it("shows the move row disabled, with no Enter hint and a Checking folder line, until the check ends", async () => {
      let finish: (read: ThreadMovePreflight) => void = () => {};
      vi.mocked(mockTransport.readThreadMovePreflight).mockReturnValue(new Promise((resolve) => { finish = resolve; }));
      await openDialog(ALPHA.id);

      expect(await option("Move to alpha")).toHaveAttribute("aria-disabled", "true");
      expect(screen.getByRole("status")).toHaveTextContent("Checking folder");
      expect(await footerHints()).not.toContain("EnterMove");
      expect(await footerHints()).toContain("EscBack");

      await act(async () => finish(preflight("~/src")));

      await screen.findByText(/^Old folder deleted/);
      expect(screen.queryByText("Checking folder")).toBeNull();
      expect(await option("Move to alpha")).not.toHaveAttribute("aria-disabled", "true");
      await waitFor(async () => expect(await footerHints()).toContain("EnterMove"));
    });

    it("keeps the move row disabled and its Enter hint away when the check fails, until a retry succeeds", async () => {
      vi.mocked(mockTransport.readThreadMovePreflight).mockRejectedValueOnce(new Error("socket closed"));
      const user = await openDialog(ALPHA.id);

      const line = await screen.findByRole("alert");
      expect(await option("Move to alpha")).toHaveAttribute("aria-disabled", "true");
      expect(await footerHints()).not.toContain("EnterMove");
      expect(within(line).getByRole("button", { name: "Retry" })).toBeVisible();

      await user.click(within(line).getByRole("button", { name: "Retry" }));

      await screen.findByText(/^Old folder deleted/);
      expect(await option("Move to alpha")).not.toHaveAttribute("aria-disabled", "true");
      await waitFor(async () => expect(await footerHints()).toContain("EnterMove"));
    });

    it("shows one line with Retry when the check fails, starts no move, and moves after a retry succeeds", async () => {
      vi.mocked(mockTransport.readThreadMovePreflight).mockRejectedValueOnce(new Error("socket closed"));
      const user = await openDialog(ALPHA.id);

      const line = await screen.findByRole("alert");
      expect(line).toHaveTextContent("Couldn't check this thread's folder.");
      await user.click(await option("Move to alpha"));
      expect(mockTransport.moveThreadToProject).not.toHaveBeenCalled();

      await user.click(within(line).getByRole("button", { name: "Retry" }));

      expect(await screen.findByText(/^Old folder deleted/)).toBeVisible();
      expect(screen.queryByRole("alert")).toBeNull();
      await user.click(await option("Move to alpha"));
      await waitFor(() => expect(mockTransport.moveThreadToProject).toHaveBeenCalledTimes(1));
    });

    it("treats a null read, which the server gives for a thread that cannot move, as a failed one", async () => {
      vi.mocked(mockTransport.readThreadMovePreflight).mockResolvedValue(null);
      const user = await openDialog(ALPHA.id);

      expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't check this thread's folder.");
      await user.click(await option("Move to alpha"));
      expect(mockTransport.moveThreadToProject).not.toHaveBeenCalled();
    });
  });

  describe("keys on the controls", () => {
    it("presses Back when Enter is pressed on it, and sends no move for the row the keyboard was on", async () => {
      const user = await openDialog(ALPHA.id);
      await screen.findByText(/^Old folder deleted/);
      await option("Move to alpha");

      await user.tab({ shift: true });
      expect(screen.getByRole("button", { name: "Back" })).toHaveFocus();
      await user.keyboard("{Enter}");

      await option("beta");
      expect(mockTransport.moveThreadToProject).not.toHaveBeenCalled();
    });

    it("presses Create here when Enter is pressed on it, instead of opening the highlighted folder", async () => {
      vi.mocked(mockTransport.readThreadMovePreflight).mockResolvedValue(preflight(null));
      vi.mocked(mockTransport.createProjectFromFolder).mockResolvedValue({ operationId: "op-1" });
      const user = await openNewProject();
      await waitFor(() => expect(screen.getByLabelText("Project name")).toHaveValue(SUGGESTED_NAME));
      await user.click(await option("Choose a location"));
      await screen.findByRole("option", { name: "src" });
      await user.keyboard("{ArrowDown}");

      await user.tab();
      expect(await screen.findByRole("button", { name: "Create project here" })).toHaveFocus();
      await user.keyboard("{Enter}");

      await waitFor(() => expect(mockTransport.createProjectFromFolder).toHaveBeenCalledExactlyOnceWith({ threadId: THREAD.id, name: SUGGESTED_NAME, parentPath: "/home/chuk/" }));
    });
  });

  describe("the input's name", () => {
    it("names the input after the field the user is in, view by view", async () => {
      vi.mocked(mockTransport.readThreadMovePreflight).mockResolvedValue(preflight(null));
      const user = await openDialog();
      expect(await screen.findByRole("combobox", { name: "Search projects" })).toBeVisible();

      await user.click(await option("New project"));
      expect(await screen.findByRole("combobox", { name: "Project name" })).toBeVisible();

      await user.click(await option("Choose a location"));
      expect(await screen.findByRole("combobox", { name: "Folder path" })).toBeVisible();
      expect(screen.getByRole("dialog", { name: "Move to project" })).toBeVisible();
    });
  });

  describe("new project", () => {
    it("shows no Create row for a first-time user until a folder is chosen, then creates in that folder with Ctrl+Enter", async () => {
      vi.mocked(mockTransport.readThreadMovePreflight).mockResolvedValue(preflight(null));
      vi.mocked(mockTransport.createProjectFromFolder).mockResolvedValue({ operationId: "op-1" });
      const user = await openNewProject();
      await waitFor(() => expect(screen.getByLabelText("Project name")).toHaveValue(SUGGESTED_NAME));

      expect(screen.getAllByRole("option").map((row) => row.textContent)).toEqual(["Choose a location"]);
      expect(screen.queryByRole("button", { name: "Create project here" })).toBeNull();

      await user.click(await option("Choose a location"));
      await screen.findByRole("option", { name: "src" });
      expect(mockTransport.filesystemBrowse).toHaveBeenLastCalledWith("~/");
      await user.keyboard("{Control>}{Enter}{/Control}");

      await waitFor(() => expect(mockTransport.createProjectFromFolder).toHaveBeenCalledExactlyOnceWith({ threadId: THREAD.id, name: SUGGESTED_NAME, parentPath: "/home/chuk/" }));
    });

    it("keeps the folder browser's keys to the browser's own, and heads the list with the folder even at home", async () => {
      vi.mocked(mockTransport.readThreadMovePreflight).mockResolvedValue(preflight(null));
      // The palette's own browser calls home too broad to add and heads it plain "Folders"; here every folder is a choice.
      vi.mocked(mockTransport.filesystemBrowse).mockResolvedValue({ ...homeListing(), isTooBroad: true });
      const user = await openNewProject();
      await user.click(await option("Choose a location"));
      await screen.findByRole("option", { name: "src" });

      expect(screen.getByText("Folders in chuk")).toBeVisible();
      expect(await footerHints()).toEqual(["↑↓Navigate", "EnterOpen", "Alt↑Parent", "EscBack"]);
    });

    it("offers Create here only for a folder the listing shows, and not while a name is typed after the last separator", async () => {
      vi.mocked(mockTransport.readThreadMovePreflight).mockResolvedValue(preflight(null));
      const user = await openNewProject();
      await waitFor(() => expect(screen.getByLabelText("Project name")).toHaveValue(SUGGESTED_NAME));
      await user.click(await option("Choose a location"));
      await screen.findByRole("option", { name: "src" });
      expect(await screen.findByRole("button", { name: "Create project here" })).toBeVisible();

      await user.type(screen.getByLabelText("Folder path"), "sr");

      expect(screen.queryByRole("button", { name: "Create project here" })).toBeNull();
    });

    it("shows Create with the folder path at once when a parent folder is remembered", async () => {
      vi.mocked(mockTransport.createProjectFromFolder).mockResolvedValue({ operationId: "op-1" });
      const user = await openNewProject();

      const create = await option(`Create ${SUGGESTED_NAME} ~/src`);
      expect(screen.getAllByRole("option").map((row) => row.textContent)).toEqual([`Create ${SUGGESTED_NAME} ~/src`, "Choose another location"]);

      await user.click(create);

      await waitFor(() => expect(mockTransport.createProjectFromFolder).toHaveBeenCalledExactlyOnceWith({ threadId: THREAD.id, name: SUGGESTED_NAME, parentPath: "~/src" }));
    });

    it("takes Create away when the name is one a project already has", async () => {
      const user = await openNewProject();
      await option(`Create ${SUGGESTED_NAME} ~/src`);

      const name = screen.getByLabelText("Project name");
      await user.clear(name);
      await user.type(name, "alpha");

      expect(await screen.findByRole("alert")).toHaveTextContent("A project named alpha already exists. Choose another name.");
      noOption(/^Create /);
      await user.keyboard("{Control>}{Enter}{/Control}");
      expect(mockTransport.createProjectFromFolder).not.toHaveBeenCalled();
    });
  });

  describe("after a create fails", () => {
    async function refuseTakenName(): Promise<{ user: UserEvent; name: HTMLElement }> {
      vi.mocked(mockTransport.createProjectFromFolder).mockResolvedValue(FOLDER_TAKEN);
      const user = await openNewProject();
      const name = screen.getByLabelText("Project name");
      await user.click(await option(`Create ${SUGGESTED_NAME} ~/src`));
      await screen.findByRole("alert");
      return { user, name };
    }

    it("says it in one short line and leaves no Create to press until the name or the location changes", async () => {
      const { user, name } = await refuseTakenName();

      expect(screen.getByRole("alert")).toHaveTextContent(`${SUGGESTED_NAME} already exists in src. Choose another name or location.`);
      expect(screen.getAllByRole("alert")).toHaveLength(1);
      noOption(/^Create /);
      // Enter lands on the row that is left, so it opens the folders and does not repeat the create.
      await waitFor(async () => expect(await footerHints()).toContain("EnterChoose"));
      expect(await footerHints()).not.toContain("CtrlEnterCreate");

      await user.click(name);
      await user.keyboard("{Control>}{Enter}{/Control}");
      expect(mockTransport.createProjectFromFolder).toHaveBeenCalledTimes(1);
      await user.keyboard("{Enter}");
      expect(await screen.findByLabelText("Folder path")).toBeVisible();
      expect(mockTransport.createProjectFromFolder).toHaveBeenCalledTimes(1);
      await user.keyboard("{Escape}");

      await user.type(name, "-2");
      await option(`Create ${SUGGESTED_NAME}-2 ~/src`);
    });

    it("still offers no Create after the user opens the folders and comes back without changing anything", async () => {
      const { user } = await refuseTakenName();

      await user.click(await option("Choose another location"));
      await screen.findByLabelText("Folder path");
      await user.keyboard("{Escape}");

      await option("Choose another location");
      noOption(/^Create /);
      expect(screen.getByRole("alert")).toHaveTextContent(`${SUGGESTED_NAME} already exists in src.`);
      expect(mockTransport.createProjectFromFolder).toHaveBeenCalledTimes(1);
    });

    it("clears the whole failure when the name is edited, the footer included", async () => {
      const { user, name } = await refuseTakenName();

      await user.type(name, "-2");

      await option(`Create ${SUGGESTED_NAME}-2 ~/src`);
      expect(screen.queryByRole("alert")).toBeNull();
      expect(await footerHints()).toContain("EnterCreate");
      expect(await footerHints()).not.toContain("EnterTry again");
    });

    it("clears a failed create when the name is edited: no notice, no Details, and Enter says Create again", async () => {
      vi.mocked(mockTransport.createProjectFromFolder).mockResolvedValue({
        status: "failed",
        error: "EACCES: permission denied, rename 'a'",
        cause: { kind: "permission" },
      });
      const user = await openNewProject();
      await user.click(await option(`Create ${SUGGESTED_NAME} ~/src`));
      await screen.findByRole("alert");
      expect(await footerHints()).toContain("EnterTry again");

      await user.type(screen.getByLabelText("Project name"), "-2");

      await option(`Create ${SUGGESTED_NAME}-2 ~/src`);
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.queryByRole("button", { name: "Details" })).toBeNull();
      expect(await footerHints()).toContain("EnterCreate");
      expect(await footerHints()).not.toContain("EnterTry again");
    });

    it("opens clean after a failure: closing and opening again shows no failure", async () => {
      await refuseTakenName();

      act(() => closeMoveThreadDialog());
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      act(() => openMoveThreadDialog(THREAD.id, null));
      await dialog();

      expect(screen.queryByRole("alert")).toBeNull();
      expect(await footerHints()).not.toContain("EnterTry again");
      await option("New project");
    });
  });

  describe("the keys under a new project's list", () => {
    it("names Enter's own action on the Create row and shows Ctrl+Enter only on the other rows, where it does something Enter does not", async () => {
      await openNewProject();
      await option(`Create ${SUGGESTED_NAME} ~/src`);

      expect(await footerHints()).toContain("EnterCreate");
      expect(await footerHints()).not.toContain("CtrlEnterCreate");
    });

    it("shows Ctrl+Enter Create when Enter would do something else", async () => {
      const user = await openNewProject();
      await option(`Create ${SUGGESTED_NAME} ~/src`);

      await user.keyboard("{ArrowDown}");

      expect(await footerHints()).toContain("EnterChoose");
      expect(await footerHints()).toContain("CtrlEnterCreate");
    });
  });

  describe("a move that fails", () => {
    it("shows one line with Details at its control, keeps the row, and tries the same row again", async () => {
      const refused: ThreadMoveResult = { status: "failed", cause: "database-busy", error: "SQLITE_BUSY: database is locked" };
      vi.mocked(mockTransport.moveThreadToProject).mockResolvedValueOnce(refused);
      const user = await openDialog(ALPHA.id);
      await user.click(await option("Move to alpha"));

      const line = await screen.findByRole("alert");
      expect(line).toHaveTextContent("Mcode's database was busy. Try again in a moment.");
      expect(screen.getAllByRole("alert")).toHaveLength(1);
      expect(screen.queryByText("SQLITE_BUSY: database is locked")).toBeNull();
      expect(screen.getByText("Try again")).toBeVisible();

      await user.click(within(line).getByRole("button", { name: "Details" }));
      expect(screen.getByText("SQLITE_BUSY: database is locked")).toBeVisible();
      await user.click(within(line).getByRole("button", { name: "Details" }));
      expect(screen.queryByText("SQLITE_BUSY: database is locked")).toBeNull();

      await user.click(await option("Move to alpha"));
      await waitFor(() => expect(mockTransport.moveThreadToProject).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    });

    it("keeps the name and the location the user chose when creating the project fails", async () => {
      vi.mocked(mockTransport.createProjectFromFolder).mockResolvedValue({
        status: "failed",
        error: "EACCES: permission denied, rename 'a'",
        cause: { kind: "permission" },
      });
      const user = await openNewProject();
      const name = screen.getByLabelText("Project name");
      await user.clear(name);
      await user.type(name, "wal-notes");

      await user.click(await option("Create wal-notes ~/src"));

      expect(await screen.findByRole("alert")).toHaveTextContent("Permission denied. Choose a location you can write to.");
      expect(screen.getAllByRole("alert")).toHaveLength(1);
      expect(name).toHaveValue("wal-notes");
      expect(await option("Create wal-notes ~/src")).toBeVisible();
      expect(screen.getByRole("button", { name: "Details" })).toBeVisible();
    });

    it("goes back to the project list when the project it was moving to is gone, and says why", async () => {
      vi.mocked(mockTransport.moveThreadToProject).mockResolvedValueOnce({ status: "destination-missing" });
      const user = await openDialog(ALPHA.id);

      await user.click(await option("Move to alpha"));

      expect(await screen.findByRole("alert")).toHaveTextContent("That project is no longer in Mcode. Choose another project.");
      await option("beta");
      noOption(/^Move to /);
    });
  });
});
