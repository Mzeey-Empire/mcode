import { createMockThread, createMockWorkspace } from "@mcode/contracts/testing";
import type { FilesystemBrowseResult, ThreadMovePreflight, ThreadMoveResult } from "@mcode/contracts/ws/methods";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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
const moveButton = () => screen.findByRole("button", { name: "Move" });
const createButton = () => screen.findByRole("button", { name: /^(Create|Try again)$/ });
const chooseLocation = () => screen.findByRole("button", { name: /^(Choose location|Change)$/ });
const nameField = () => screen.getByLabelText("Name");
const isDisabled = (button: HTMLElement) => button.getAttribute("aria-disabled") === "true";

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
  await screen.findByLabelText("Name");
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
    it("opens the confirm step on Enter and moves nothing, and the move is one Enter on Move", async () => {
      const user = await openDialog();
      await waitFor(async () => expect(await option("alpha")).toHaveAttribute("aria-selected", "true"));
      expect(screen.queryByRole("button", { name: "Move" })).toBeNull();

      await user.keyboard("{Enter}");

      expect(await screen.findByRole("heading", { name: "Move to alpha" })).toBeVisible();
      expect(await moveButton()).toHaveFocus();
      expect(mockTransport.moveThreadToProject).not.toHaveBeenCalled();

      await user.keyboard("{Enter}");

      await waitFor(() => expect(mockTransport.moveThreadToProject).toHaveBeenCalledExactlyOnceWith({ threadId: THREAD.id, workspaceId: ALPHA.id, target: { kind: "local" } }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(useSidebarUiStore.getState().expandedProjects.has(ALPHA.id)).toBe(true);
    });

    it("walks back one view on Esc, and closes only from the first view", async () => {
      const user = await openDialog();
      await user.click(await option("alpha"));
      await screen.findByRole("heading", { name: "Move to alpha" });

      await user.keyboard("{Escape}");

      await option("beta");
      expect(await screen.findByRole("dialog", { name: "Move to project" })).toBeVisible();

      await user.keyboard("{Escape}");

      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    });

    it("steps back with the back arrow, the Projects row and the project's name as it does with Esc, and the first view has none", async () => {
      const user = await openDialog();
      expect(screen.queryByRole("button", { name: "Back" })).toBeNull();

      await user.click(await option("alpha"));
      await user.click(await screen.findByRole("button", { name: "Back" }));
      await option("beta");
      expect(screen.queryByRole("button", { name: "Back" })).toBeNull();

      await user.click(await option("alpha"));
      await user.click(await screen.findByRole("button", { name: "Projects" }));
      await option("beta");

      await user.click(await option("alpha"));
      await user.click(await screen.findByRole("button", { name: /^alpha, back to the project list/ }));
      await option("beta");
    });

    it("names the thread on the top line of every step", async () => {
      const user = await openDialog();
      const open = await dialog();
      expect(within(open).getByText("Moving")).toBeVisible();
      expect(open).toHaveTextContent("SQLite WAL vs rollback journal");

      await user.click(await option("alpha"));
      await screen.findByRole("heading", { name: "Move to alpha" });
      expect(within(open).getByText("Moving")).toBeVisible();
      expect(open).toHaveTextContent("SQLite WAL vs rollback journal");
      await user.keyboard("{Escape}");

      await user.click(await option("New project"));
      await screen.findByLabelText("Name");
      expect(within(open).getByText("Moving")).toBeVisible();
      expect(open).toHaveTextContent("SQLite WAL vs rollback journal");
    });

    it("opens a dropped thread straight on the project's confirm step, one step back from the list", async () => {
      const user = await openDialog(BETA.id);

      await screen.findByRole("heading", { name: "Move to beta" });
      noOption(/^alpha$/);

      await user.keyboard("{Escape}");

      await option("alpha");
      expect(await screen.findByRole("dialog", { name: "Move to project" })).toBeVisible();
    });

    it("opens on the project list when the drop named something that is not a project", async () => {
      await openDialog(HIDDEN.id);

      await option("alpha");
      expect(screen.queryByRole("heading", { name: /^Move to / })).toBeNull();
    });

    it("leaves the project list without a key-hint footer", async () => {
      await openDialog();

      await option("alpha");
      expect((await dialog()).querySelector('[data-slot="palette-footer"]')).toBeNull();
    });
  });

  describe("the check of the thread's folder", () => {
    function holdCheck(): { finish: (read: ThreadMovePreflight | null) => void } {
      const held = { finish: (_read: ThreadMovePreflight | null) => {} };
      vi.mocked(mockTransport.readThreadMovePreflight).mockReturnValue(new Promise((resolve) => { held.finish = resolve; }));
      return held;
    }

    it("starts no move while the check is pending, keeps focus on Move, and moves once it ends", async () => {
      const held = holdCheck();
      const user = await openDialog(ALPHA.id);
      const move = await moveButton();

      expect(move).toHaveAttribute("aria-disabled", "true");
      expect(move).toHaveFocus();
      await user.keyboard("{Enter}");
      await user.click(move);
      expect(mockTransport.moveThreadToProject).not.toHaveBeenCalled();
      expect(move).toHaveFocus();

      await act(async () => held.finish(preflight("~/src")));
      await waitFor(() => expect(move).not.toHaveAttribute("aria-disabled", "true"));
      await user.keyboard("{Enter}");

      await waitFor(() => expect(mockTransport.moveThreadToProject).toHaveBeenCalledTimes(1));
    });

    it("says Checking folder in the footer until the check ends", async () => {
      const held = holdCheck();
      await openDialog(ALPHA.id);
      await moveButton();

      expect(screen.getByRole("status")).toHaveTextContent("Checking folder");

      await act(async () => held.finish(preflight("~/src")));

      await waitFor(() => expect(screen.queryByText("Checking folder")).toBeNull());
    });

    it("holds Move and shows one line with Retry when the check fails, and moves after a retry succeeds", async () => {
      vi.mocked(mockTransport.readThreadMovePreflight).mockRejectedValueOnce(new Error("socket closed"));
      const user = await openDialog(ALPHA.id);

      const line = await screen.findByRole("alert");
      expect(line).toHaveTextContent("Couldn't check this thread's folder.");
      expect(await moveButton()).toHaveAttribute("aria-disabled", "true");
      await user.keyboard("{Enter}");
      expect(mockTransport.moveThreadToProject).not.toHaveBeenCalled();

      await user.click(within(line).getByRole("button", { name: "Retry" }));

      await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
      expect(await moveButton()).not.toHaveAttribute("aria-disabled", "true");
      await user.keyboard("{Enter}");
      await waitFor(() => expect(mockTransport.moveThreadToProject).toHaveBeenCalledTimes(1));
    });

    it("treats a null read, which the server gives for a thread that cannot move, as a failed one", async () => {
      vi.mocked(mockTransport.readThreadMovePreflight).mockResolvedValue(null);
      const user = await openDialog(ALPHA.id);

      expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't check this thread's folder.");
      await user.click(await moveButton());
      expect(mockTransport.moveThreadToProject).not.toHaveBeenCalled();
    });
  });

  describe("keys on the controls", () => {
    it("presses Back when Enter is pressed on it, and sends no move", async () => {
      const user = await openDialog(ALPHA.id);
      await moveButton();

      // Move, then the project's name, the Projects row and the arrow: a non-git project has no workspace menu to cross.
      await user.tab({ shift: true });
      await user.tab({ shift: true });
      await user.tab({ shift: true });
      expect(screen.getByRole("button", { name: "Back" })).toHaveFocus();
      await user.keyboard("{Enter}");

      await option("beta");
      expect(mockTransport.moveThreadToProject).not.toHaveBeenCalled();
    });

    it("ignores a held Enter on Move, so Enter held on a project cannot open the step and move the thread in one press", async () => {
      await openDialog(ALPHA.id);
      const move = await moveButton();

      // A cancelled keydown is the one a browser does not turn into a click.
      expect(fireEvent.keyDown(move, { key: "Enter", repeat: true })).toBe(false);
      expect(fireEvent.keyDown(move, { key: "Enter" })).toBe(true);
    });

    it("presses Create here when Enter is pressed on it, instead of opening the highlighted folder", async () => {
      vi.mocked(mockTransport.readThreadMovePreflight).mockResolvedValue(preflight(null));
      vi.mocked(mockTransport.createProjectFromFolder).mockResolvedValue({ operationId: "op-1" });
      const user = await openNewProject();
      await waitFor(() => expect(nameField()).toHaveValue(SUGGESTED_NAME));
      await user.click(await chooseLocation());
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
      expect(await screen.findByRole("textbox", { name: "Name" })).toBeVisible();

      await user.click(await chooseLocation());
      expect(await screen.findByRole("combobox", { name: "Folder path" })).toBeVisible();
      expect(screen.getByRole("dialog", { name: "Move to project" })).toBeVisible();
    });
  });

  describe("new project", () => {
    it("shows no Create row for a first-time user until a folder is chosen, then creates in that folder with Ctrl+Enter", async () => {
      vi.mocked(mockTransport.readThreadMovePreflight).mockResolvedValue(preflight(null));
      vi.mocked(mockTransport.createProjectFromFolder).mockResolvedValue({ operationId: "op-1" });
      const user = await openNewProject();
      await waitFor(() => expect(nameField()).toHaveValue(SUGGESTED_NAME));

      expect(screen.getByText("None yet")).toBeVisible();
      expect(isDisabled(await createButton())).toBe(true);
      expect(screen.queryByRole("button", { name: "Create project here" })).toBeNull();

      await user.click(await chooseLocation());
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
      await user.click(await chooseLocation());
      await screen.findByRole("option", { name: "src" });

      expect(screen.getByText("Folders in chuk")).toBeVisible();
      expect(await footerHints()).toContain("Alt↑Parent");
      expect(screen.getByRole("button", { name: "Create project here" })).toBeVisible();
    });

    it("offers Create here only for a folder the listing shows, and not while a name is typed after the last separator", async () => {
      vi.mocked(mockTransport.readThreadMovePreflight).mockResolvedValue(preflight(null));
      const user = await openNewProject();
      await waitFor(() => expect(nameField()).toHaveValue(SUGGESTED_NAME));
      await user.click(await chooseLocation());
      await screen.findByRole("option", { name: "src" });
      await waitFor(() => expect(isDisabled(screen.getByRole("button", { name: "Create project here" }))).toBe(false));

      await user.type(screen.getByLabelText("Folder path"), "sr");

      expect(isDisabled(screen.getByRole("button", { name: "Create project here" }))).toBe(true);
    });

    it("shows the remembered folder in the Location box at once and creates there from Create", async () => {
      vi.mocked(mockTransport.createProjectFromFolder).mockResolvedValue({ operationId: "op-1" });
      const user = await openNewProject();

      expect(screen.getByText("~/src")).toBeVisible();
      await user.click(await createButton());

      await waitFor(() => expect(mockTransport.createProjectFromFolder).toHaveBeenCalledExactlyOnceWith({ threadId: THREAD.id, name: SUGGESTED_NAME, parentPath: "~/src" }));
    });

    it("creates when Enter is pressed in the Name field", async () => {
      vi.mocked(mockTransport.createProjectFromFolder).mockResolvedValue({ operationId: "op-1" });
      const user = await openNewProject();

      await user.click(nameField());
      await user.keyboard("{Enter}");

      await waitFor(() => expect(mockTransport.createProjectFromFolder).toHaveBeenCalledExactlyOnceWith({ threadId: THREAD.id, name: SUGGESTED_NAME, parentPath: "~/src" }));
    });

    it("takes Create away, in place and disabled, when the name is one a project already has", async () => {
      const user = await openNewProject();
      expect(isDisabled(await createButton())).toBe(false);

      const name = nameField();
      await user.clear(name);
      await user.type(name, "alpha");

      expect(await screen.findByRole("alert")).toHaveTextContent("A project named alpha already exists. Choose another name.");
      expect(isDisabled(await createButton())).toBe(true);
      await user.keyboard("{Enter}");
      await user.keyboard("{Control>}{Enter}{/Control}");
      expect(mockTransport.createProjectFromFolder).not.toHaveBeenCalled();
    });

    it("says a slash cannot be in the name, under the Name field", async () => {
      const user = await openNewProject();

      await user.type(nameField(), "/x");

      expect(await screen.findByRole("alert")).toHaveTextContent("Names can't contain a slash.");
      expect(isDisabled(await createButton())).toBe(true);
    });
  });

  describe("after a create fails", () => {
    async function refuseTakenName(): Promise<{ user: UserEvent; name: HTMLElement }> {
      vi.mocked(mockTransport.createProjectFromFolder).mockResolvedValue(FOLDER_TAKEN);
      const user = await openNewProject();
      const name = nameField();
      await user.click(await createButton());
      await screen.findByRole("alert");
      return { user, name };
    }

    it("says it in one short line and leaves Create disabled until the name or the location changes", async () => {
      const { user, name } = await refuseTakenName();

      expect(screen.getByRole("alert")).toHaveTextContent(`~/src already has a ${SUGGESTED_NAME} folder. Pick another name or location.`);
      expect(screen.getAllByRole("alert")).toHaveLength(1);
      expect(isDisabled(await createButton())).toBe(true);

      await user.click(name);
      await user.keyboard("{Control>}{Enter}{/Control}");
      await user.keyboard("{Enter}");
      expect(mockTransport.createProjectFromFolder).toHaveBeenCalledTimes(1);

      await user.type(name, "-2");
      await waitFor(() => expect(isDisabled(screen.getByRole("button", { name: "Create" }))).toBe(false));
    });

    it("still offers no Create after the user opens the folders and comes back without changing anything", async () => {
      const { user } = await refuseTakenName();

      await user.click(await chooseLocation());
      await screen.findByLabelText("Folder path");
      await user.keyboard("{Escape}");

      await chooseLocation();
      expect(isDisabled(await createButton())).toBe(true);
      expect(screen.getByRole("alert")).toHaveTextContent(`~/src already has a ${SUGGESTED_NAME} folder.`);
      expect(mockTransport.createProjectFromFolder).toHaveBeenCalledTimes(1);
    });

    it("clears the whole failure when the name is edited, the footer included", async () => {
      const { user, name } = await refuseTakenName();

      await user.type(name, "-2");

      await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
      expect(await screen.findByRole("button", { name: "Create" })).toBeVisible();
      expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    });

    it("clears a failed create when the name is edited: no notice, no Details, and Enter says Create again", async () => {
      vi.mocked(mockTransport.createProjectFromFolder).mockResolvedValue({
        status: "failed",
        error: "EACCES: permission denied, rename 'a'",
        cause: { kind: "permission" },
      });
      const user = await openNewProject();
      await user.click(await createButton());
      await screen.findByRole("alert");
      expect(await screen.findByRole("button", { name: "Try again" })).toBeVisible();

      await user.type(nameField(), "-2");

      expect(await screen.findByRole("button", { name: "Create" })).toBeVisible();
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.queryByRole("button", { name: "Details" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    });

    it("opens clean after a failure: closing and opening again shows no failure", async () => {
      await refuseTakenName();

      act(() => closeMoveThreadDialog());
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      act(() => openMoveThreadDialog(THREAD.id, null));
      await dialog();

      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
      await option("New project");
    });
  });

  describe("a move that fails", () => {
    it("shows one line with Details at its control, keeps the step, and sends the same move again from Try again", async () => {
      const refused: ThreadMoveResult = { status: "failed", cause: "database-busy", error: "SQLITE_BUSY: database is locked" };
      vi.mocked(mockTransport.moveThreadToProject).mockResolvedValueOnce(refused);
      const user = await openDialog(ALPHA.id);
      await user.click(await moveButton());

      const line = await screen.findByRole("alert");
      expect(line).toHaveTextContent("Mcode's database was busy.");
      expect(line).toHaveTextContent("The thread hasn't moved. Try again in a moment.");
      expect(screen.getAllByRole("alert")).toHaveLength(1);
      expect(screen.queryByText("SQLITE_BUSY: database is locked")).toBeNull();
      expect(screen.queryByRole("button", { name: "Move" })).toBeNull();
      expect(await screen.findByRole("button", { name: "Try again" })).toHaveFocus();

      await user.click(screen.getByRole("button", { name: "Details" }));
      expect(screen.getByRole("region", { name: "Error details" })).toHaveTextContent("SQLITE_BUSY: database is locked");
      await user.click(screen.getByRole("button", { name: "Hide details" }));
      expect(screen.queryByRole("region", { name: "Error details" })).toBeNull();

      await user.click(screen.getByRole("button", { name: "Try again" }));
      await waitFor(() => expect(mockTransport.moveThreadToProject).toHaveBeenCalledTimes(2));
      expect(vi.mocked(mockTransport.moveThreadToProject).mock.calls[1]).toEqual(vi.mocked(mockTransport.moveThreadToProject).mock.calls[0]);
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    });


    it("keeps the name and the location the user chose when creating the project fails", async () => {
      vi.mocked(mockTransport.createProjectFromFolder).mockResolvedValue({
        status: "failed",
        error: "EACCES: permission denied, rename 'a'",
        cause: { kind: "permission" },
      });
      const user = await openNewProject();
      const name = nameField();
      await user.clear(name);
      await user.type(name, "wal-notes");

      await user.click(await createButton());

      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent("Permission denied.");
      expect(alert).toHaveTextContent("Choose a location you can write to.");
      expect(screen.getAllByRole("alert")).toHaveLength(1);
      expect(name).toHaveValue("wal-notes");
      expect(screen.getByText("~/src")).toBeVisible();
      expect(screen.getByRole("button", { name: "Try again" })).toBeVisible();
      expect(screen.getByRole("button", { name: "Details" })).toBeVisible();
    });

    it("goes back to the project list when the project it was moving to is gone, and says why", async () => {
      vi.mocked(mockTransport.moveThreadToProject).mockResolvedValueOnce({ status: "destination-missing" });
      const user = await openDialog(ALPHA.id);

      await user.click(await moveButton());

      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent("That project is no longer in Mcode.");
      expect(alert).toHaveTextContent("Choose another project.");
      await option("beta");
      expect(screen.queryByRole("heading", { name: /^Move to / })).toBeNull();
    });

  });
});
