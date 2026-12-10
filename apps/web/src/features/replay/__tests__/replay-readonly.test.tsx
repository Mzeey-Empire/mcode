// @vitest-environment jsdom
import { mockTransport } from "@/__tests__/mocks/transport";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createMockThread, createMockWorkspace } from "@mcode/contracts/testing";
import { ThreadOptionsMenu } from "@/features/projects/sidebar/thread-menu";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { createReplayClient } from "../replay-client";
import { installReplayClient } from "../replay-application";
import type { ReplayStatus } from "@mcode/contracts/models/replay";

vi.mock("@/transport", async (original) => ({
  ...await original<typeof import("@/transport")>(), getTransport: () => mockTransport,
}));
afterEach(cleanup);

it("offers mutation actions for normal threads and only copy actions for a replay", async () => {
  const workspace = createMockWorkspace({ id: "project", name: "Replays", kind: "no_project" });
  useWorkspaceStore.setState({ workspaces: [workspace], threads: [createMockThread({ id: "root", workspace_id: workspace.id })] });
  const actions = { onRename: () => {}, onDelete: () => {}, onOpenProjectSettings: () => {}, renamingThreadId: null };
  const target = { threadId: "root", threadTitle: "Recording", workspacePath: "", worktreePath: null };
  const menu = () => <ThreadOptionsMenu target={target} actions={actions} trigger={<button>Options</button>} />;
  const view = render(menu());
  fireEvent.click(screen.getByRole("button", { name: "Options" }));
  expect(await screen.findByRole("menuitem", { name: "Rename thread" })).toBeVisible();
  expect(screen.getByRole("menuitem", { name: "Delete" })).toBeVisible();
  expect(screen.getByRole("menuitem", { name: "Move to project…" })).toBeVisible();
  view.unmount();
  const status: ReplayStatus = {
    fixtureId: "fixture", title: "Recording", rootThreadId: "root", threadIds: ["root"],
    generation: 1, cursor: 0, eventCount: 10, offsetMs: 0, durationMs: 60_000, playing: false,
    speed: 1, loop: null, replayTime: "2000-01-01T00:00:00.000Z", error: null,
  };
  const client = createReplayClient(async () => [status]);
  const dispose = installReplayClient(client);
  await client.connect();
  render(menu());
  fireEvent.click(screen.getByRole("button", { name: "Options" }));
  expect(await screen.findByRole("menuitem", { name: "Copy" })).toBeVisible();
  expect(screen.queryByRole("menuitem", { name: "Rename thread" })).not.toBeInTheDocument();
  expect(screen.queryByRole("menuitem", { name: "Delete" })).not.toBeInTheDocument();
  expect(screen.queryByRole("menuitem", { name: "Move to project…" })).not.toBeInTheDocument();
  expect(screen.queryByRole("menuitem", { name: "Close thread" })).not.toBeInTheDocument();
  cleanup();
  dispose();
});
