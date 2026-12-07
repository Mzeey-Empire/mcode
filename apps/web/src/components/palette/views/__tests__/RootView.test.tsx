import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMockThread, createMockWorkspace } from "@mcode/contracts/testing";
import { useUiStore } from "@/stores/uiStore";
import type { Workspace } from "@/transport/types";
import { clearCommands, registerCommand } from "@/lib/command-registry";

const mocks = vi.hoisted(() => ({
  palette: { query: ">", close: () => undefined },
  workspace: { workspaces: [] as Workspace[], activeWorkspaceId: null as string | null, setActiveWorkspace: () => undefined, setActiveThread: () => undefined },
  recent: { threads: [] as unknown[], fetch: () => undefined },
}));

vi.mock("@/stores/commandPaletteStore", () => ({
  useCommandPaletteStore: (selector: (state: typeof mocks.palette) => unknown) => selector(mocks.palette),
}));

vi.mock("@/features/projects/state/workspaceStore", () => ({
  useWorkspaceStore: (selector: (state: typeof mocks.workspace) => unknown) => selector(mocks.workspace),
}));

vi.mock("@/stores/recentThreadsStore", () => ({
  useRecentThreadsStore: (selector: (state: typeof mocks.recent) => unknown) => selector(mocks.recent),
}));

vi.mock("@/lib/platform", () => ({ isMac: false, isWindows: true }));

vi.mock("@/components/ui/command", () => ({
  CommandList: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  CommandEmpty: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  CommandGroup: ({ heading, children }: { heading: string; children: React.ReactNode }) => (
    <section aria-label={heading}>{children}</section>
  ),
  CommandItem: ({ children, onSelect, disabled }: { children: React.ReactNode; onSelect?: () => void; disabled?: boolean }) => (
    <button type="button" disabled={disabled} onClick={onSelect}>{children}</button>
  ),
}));

import { RootView } from "../RootView";

describe("RootView", () => {
  afterEach(() => {
    cleanup();
    clearCommands();
    mocks.workspace.workspaces = [];
    mocks.workspace.activeWorkspaceId = null;
    mocks.palette.query = ">";
    mocks.recent.threads = [];
    useUiStore.setState({ primarySurface: "chat" });
  });

  it("lists recent projects but never a hidden No project workspace", () => {
    mocks.palette.query = "";
    mocks.workspace.workspaces = [
      createMockWorkspace({ id: "ws-project", name: "fixture-repo", last_opened_at: 2 }),
      createMockWorkspace({ id: "ws-hidden", name: "No project", kind: "no_project", is_git_repo: false, last_opened_at: 3 }),
    ];

    render(<RootView />);

    const recent = screen.getByRole("region", { name: "Recent Projects" });
    expect(within(recent).getByText("fixture-repo")).toBeInTheDocument();
    expect(within(recent).queryByText("No project")).toBeNull();
  });

  it("leaves out a project-only command while a No project thread is active", () => {
    mocks.workspace.workspaces = [
      createMockWorkspace({ id: "ws-project", name: "mcode" }),
      createMockWorkspace({ id: "ws-hidden", name: "No project", kind: "no_project", is_git_repo: false }),
    ];
    registerCommand({ id: "changes.toggle", title: "Toggle Changes Panel", category: "View", handler: () => undefined, projectOnly: true });
    registerCommand({ id: "files.toggle", title: "Toggle Files", category: "View", handler: () => undefined });

    mocks.workspace.activeWorkspaceId = "ws-hidden";
    const { rerender } = render(<RootView />);
    expect(screen.getByText("Toggle Files")).toBeInTheDocument();
    expect(screen.queryByText("Toggle Changes Panel")).toBeNull();

    mocks.workspace.activeWorkspaceId = "ws-project";
    rerender(<RootView />);
    expect(screen.getByText("Toggle Changes Panel")).toBeInTheDocument();
  });

  it("renames an open action when its command is registered again with a new title", () => {
    const dispose = registerCommand({ id: "plan.implement", title: "Implement v2", category: "Plan", handler: () => undefined });
    render(<RootView />);
    expect(screen.getByText("Implement v2")).toBeInTheDocument();

    act(() => {
      dispose();
      registerCommand({ id: "plan.implement", title: "Implement v3", category: "Plan", handler: () => undefined });
    });

    expect(screen.getByText("Implement v3")).toBeInTheDocument();
    expect(screen.queryByText("Implement v2")).toBeNull();
  });

  it("lists Move thread to project first among the quick actions and runs it", async () => {
    mocks.palette.query = "";
    const open = vi.fn();
    registerCommand({ id: "thread.new", title: "New thread", category: "Thread", handler: () => undefined });
    registerCommand({ id: "thread.moveToProject", title: "Move thread to project…", category: "Thread", handler: open });

    render(<RootView />);

    const quick = screen.getByRole("region", { name: "Quick actions" });
    expect(within(quick).getAllByRole("button").map((item) => item.textContent)).toEqual([
      expect.stringMatching(/^Move thread to project…/),
      expect.stringMatching(/^New thread/),
    ]);
    fireEvent.click(within(quick).getByRole("button", { name: "Move thread to project…" }));
    await waitFor(() => expect(open).toHaveBeenCalledTimes(1));
  });

  it("shows the chat when a recent thread is picked while the Pull requests page is open", () => {
    mocks.palette.query = "";
    mocks.recent.threads = [{ ...createMockThread({ id: "thread-recent", title: "Fix the login bug", workspace_id: "ws-1" }), workspace_name: "Alpha", workspace_path: "/alpha" }];
    useUiStore.setState({ primarySurface: "pullRequests" });

    render(<RootView />);
    fireEvent.click(screen.getByRole("button", { name: /Fix the login bug/ }));

    expect(useUiStore.getState().primarySurface).toBe("chat");
  });

  it("lists a command with a disabled reason greyed out and says why", () => {
    mocks.palette.query = "";
    registerCommand({ id: "thread.moveToProject", title: "Move thread to project…", category: "Thread", handler: () => undefined, disabledReason: "This thread is running" });

    render(<RootView />);

    const item = screen.getByRole("button", { name: /^Move thread to project…/ });
    expect(item).toBeDisabled();
    expect(item).toHaveTextContent("This thread is running");
  });

  it("offers New thread without a project as a quick action, and runs it", async () => {
    mocks.palette.query = "";
    const begin = vi.fn();
    registerCommand({ id: "thread.newNoProject", title: "New thread without a project", category: "Thread", handler: begin });
    registerCommand({ id: "plan.implement", title: "Implement v2", category: "Plan", handler: () => undefined });

    render(<RootView />);

    const quick = screen.getByRole("region", { name: "Quick actions" });
    expect(within(quick).queryByText("Implement v2")).toBeNull();
    fireEvent.click(within(quick).getByText("New thread without a project"));
    await waitFor(() => expect(begin).toHaveBeenCalledTimes(1));
  });
});
