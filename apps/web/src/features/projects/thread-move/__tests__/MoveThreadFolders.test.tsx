import { createMockThread, createMockWorkspace } from "@mcode/contracts/testing";
import type { FilesystemBrowseResult, ThreadMovePreflight } from "@mcode/contracts/ws/methods";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockTransport } from "@/__tests__/mocks/transport";

vi.mock("@/transport", async () => ({
  ...(await vi.importActual("@/transport")),
  getTransport: () => mockTransport,
}));

const browser = vi.hoisted(() => ({ windows: false, mac: false }));
// The folders are on the server, so the browser's own operating system must not decide what counts as the same folder.
vi.mock("@/lib/platform", () => ({
  get isWindows() { return browser.windows; },
  get isMac() { return browser.mac; },
}));

import { useWorkspaceStore } from "../../state/workspaceStore";
import { MoveThreadDialogHost } from "../MoveThreadDialog";
import { closeMoveThreadDialog, openMoveThreadDialog } from "../move-thread-store";

const HIDDEN = createMockWorkspace({ id: "ws-hidden", name: "No project", path: "/home/.mcode/no-project/a", kind: "no_project", is_git_repo: false });
const THREAD = createMockThread({ id: "t-1", title: "SQLite WAL vs rollback journal", workspace_id: HIDDEN.id });
const SUGGESTED_NAME = "sqlite-wal-vs-rollback";

const PREFLIGHT: ThreadMovePreflight = {
  hasFiles: true,
  otherThreadsInFolder: { count: 0, titles: [] },
  deadline: new Date(2026, 11, 3, 12).toISOString(),
  suggestedName: SUGGESTED_NAME,
};

function listing(...names: readonly string[]): FilesystemBrowseResult {
  return { path: "/home/chuk/", parent: "/home", entries: names.map((name) => ({ name, isDir: true })), requestedPath: "folder", isTooBroad: false };
}

const option = (name: string | RegExp) => screen.findByRole("option", { name });
const createHere = () => screen.getByRole("button", { name: "Create project here" });
const createHereOffered = () => createHere().getAttribute("aria-disabled") !== "true";

async function openFolders(): Promise<UserEvent> {
  const user = userEvent.setup();
  render(<MoveThreadDialogHost />);
  act(() => openMoveThreadDialog(THREAD.id, null));
  // With no project to choose, the dialog opens on the new project.
  await waitFor(() => expect(screen.getByLabelText("Name")).toHaveValue(SUGGESTED_NAME));
  await user.click(await screen.findByRole("button", { name: /^(Choose location|Change)$/ }));
  return user;
}

describe("MoveThreadDialog folder step", () => {
  beforeEach(() => {
    Element.prototype.scrollIntoView = () => {};
    browser.windows = false;
    browser.mac = false;
    useWorkspaceStore.setState({
      workspaces: [HIDDEN],
      workspacesLoaded: true,
      threads: [THREAD],
      activeThreadId: THREAD.id,
      activeWorkspaceId: HIDDEN.id,
      pendingNewThread: false,
    });
    vi.mocked(mockTransport.readThreadMovePreflight).mockReset().mockResolvedValue(PREFLIGHT);
    vi.mocked(mockTransport.readWorkspaceMoveStatus).mockReset().mockResolvedValue(null);
    vi.mocked(mockTransport.createProjectFromFolder).mockReset();
    vi.mocked(mockTransport.filesystemBrowse).mockReset().mockResolvedValue(listing("src"));
  });

  afterEach(() => {
    cleanup();
    closeMoveThreadDialog();
    useWorkspaceStore.setState({ workspaces: [], threads: [], activeThreadId: null, activeWorkspaceId: null });
  });

  describe("a folder that already holds the project's name", () => {
    it.each([
      ["Linux", { windows: false, mac: false }],
      ["Windows", { windows: true, mac: false }],
      ["macOS", { windows: false, mac: true }],
    ])("is a different folder when its name differs only in letter case, in a browser on %s", async (_name, flags) => {
      Object.assign(browser, flags);
      vi.mocked(mockTransport.filesystemBrowse).mockResolvedValue(listing(SUGGESTED_NAME.toUpperCase()));
      await openFolders();

      await option(SUGGESTED_NAME.toUpperCase());
      await waitFor(() => expect(createHereOffered()).toBe(true));
      expect(screen.queryByRole("alert")).toBeNull();
    });

    it("leaves a disk that ignores letter case to the server, whose refusal keeps Create away", async () => {
      vi.mocked(mockTransport.filesystemBrowse).mockResolvedValue(listing(SUGGESTED_NAME.toUpperCase()));
      vi.mocked(mockTransport.createProjectFromFolder).mockResolvedValue({ status: "failed", error: "Project destination already exists", cause: { kind: "other" } });
      const user = await openFolders();

      await user.click(await screen.findByRole("button", { name: "Create project here" }));

      expect(await screen.findByRole("alert")).toHaveTextContent(`/home/chuk/ already has a ${SUGGESTED_NAME} folder.`);
      expect(mockTransport.createProjectFromFolder).toHaveBeenCalledOnce();
      expect(screen.getByRole("button", { name: "Create" })).toHaveAttribute("aria-disabled", "true");
    });

    it("is the same folder when the name matches exactly", async () => {
      vi.mocked(mockTransport.filesystemBrowse).mockResolvedValue(listing(SUGGESTED_NAME));
      await openFolders();

      expect(await screen.findByRole("alert")).toHaveTextContent(`/home/chuk/ already has a ${SUGGESTED_NAME} folder. Pick another name or location.`);
      expect(createHereOffered()).toBe(false);
    });
  });

  describe("a folder that cannot be listed", () => {
    it("shows one line with Retry in place of the list, and lists the folders after a retry", async () => {
      vi.mocked(mockTransport.filesystemBrowse).mockRejectedValueOnce(new Error("socket closed"));
      const user = await openFolders();

      const line = await screen.findByRole("alert");
      expect(line).toHaveTextContent("Could not browse this path.");
      expect(screen.getAllByRole("alert")).toHaveLength(1);
      expect(screen.queryByText("Check the path or retry the folder listing.")).toBeNull();
      expect(screen.queryByRole("option")).toBeNull();

      await user.click(within(line).getByRole("button", { name: "Retry" }));

      expect(await option("src")).toBeVisible();
      expect(screen.queryByRole("alert")).toBeNull();
    });
  });
});
