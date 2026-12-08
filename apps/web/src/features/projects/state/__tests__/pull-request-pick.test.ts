// @vitest-environment jsdom
import { createMockThread, createMockWorkspace } from "@mcode/contracts/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useThreadDraftStore } from "@/stores/threadDraftStore";
import { RpcError } from "@/transport/ws-transport";
import { useWorkspaceStore, __clearPendingThreadCreationsForTests } from "../workspaceStore";
import { mockTransport } from "../../../../__tests__/mocks/transport";

vi.mock("@/transport", async () => ({
  ...(await vi.importActual("@/transport")),
  getTransport: () => mockTransport,
}));

const workspace = createMockWorkspace({ id: "ws-pick" });
const createAndSend = () => vi.mocked(mockTransport.createAndSendMessage);

function refuseWithMismatch(): void {
  createAndSend().mockRejectedValue(new RpcError("Pull request #42 is not in acme/app", "pull_request_repository_mismatch"));
}

function pickPullRequest(number: number, repository?: string): void {
  useWorkspaceStore.getState().setNewThreadBranchFromPr("fix/login", { number, repository });
}

describe("picked pull request at first send", () => {
  beforeEach(() => {
    localStorage.clear();
    __clearPendingThreadCreationsForTests();
    vi.clearAllMocks();
    useThreadDraftStore.setState({ drafts: {} });
    useWorkspaceStore.setState({
      workspaces: [workspace],
      activeWorkspaceId: workspace.id,
      threads: [],
      activeThreadId: null,
    });
    useWorkspaceStore.getState().setPendingNewThread(true);
    useWorkspaceStore.getState().setNewThreadMode("worktree");
  });

  it("sends the pick with its repository", async () => {
    const created = createMockThread({ id: "pr-thread", workspace_id: workspace.id });
    createAndSend().mockResolvedValue({ ...created, runtimeSnapshot: { threadId: created.id, turnExecutionId: null, phase: "running" } });
    pickPullRequest(42, "acme/app");

    await useWorkspaceStore.getState().createAndSendMessage("Review it", "gpt-5.5");

    expect(createAndSend().mock.calls[0]?.[0]).toMatchObject({ pullRequest: { repository: "acme/app", number: 42 } });
  });

  it("refuses to send a number-only pick instead of dropping its link", async () => {
    pickPullRequest(42);

    await expect(useWorkspaceStore.getState().createAndSendMessage("Review it", "gpt-5.5")).rejects.toThrow("Pick #42 again");

    expect(createAndSend()).not.toHaveBeenCalled();
    expect(useWorkspaceStore.getState().threads).toEqual([]);
  });

  describe("when the server refuses the pick for another repository", () => {
    it("turns the placeholder back into a flagged draft that keeps the prompt and the pick", async () => {
      refuseWithMismatch();
      pickPullRequest(42, "acme/app");

      await expect(useWorkspaceStore.getState().createAndSendMessage("Review it", "gpt-5.5")).rejects.toBeInstanceOf(RpcError);

      const state = useWorkspaceStore.getState();
      expect(state.threads).toEqual([]);
      const [draft] = Object.values(useThreadDraftStore.getState().drafts);
      expect(Object.keys(useThreadDraftStore.getState().drafts)).toHaveLength(1);
      expect(draft?.draft.input).toBe("Review it");
      expect(draft?.target).toMatchObject({
        mode: "worktree",
        branch: "fix/login",
        branchSource: "pr",
        pullRequestNumber: 42,
        pullRequestRepository: "acme/app",
        pullRequestRejected: true,
      });
      expect(state.activeDraftId).toBe(draft?.id);
      expect(state.activeThreadId).toBeNull();
      expect(state).toMatchObject({
        newThreadBranchSource: "pr",
        newThreadPullRequestNumber: 42,
        newThreadPullRequestRepository: "acme/app",
        newThreadPullRequestRejected: true,
      });
    });

    it("is cleared by picking again, and the next send links the new pick", async () => {
      refuseWithMismatch();
      pickPullRequest(42, "acme/app");
      await expect(useWorkspaceStore.getState().createAndSendMessage("Review it", "gpt-5.5")).rejects.toBeInstanceOf(RpcError);

      pickPullRequest(43, "acme/other");
      expect(useWorkspaceStore.getState().newThreadPullRequestRejected).toBe(false);
      const created = createMockThread({ id: "pr-thread", workspace_id: workspace.id });
      createAndSend().mockResolvedValue({ ...created, runtimeSnapshot: { threadId: created.id, turnExecutionId: null, phase: "running" } });
      await useWorkspaceStore.getState().createAndSendMessage("Review it", "gpt-5.5");

      expect(createAndSend().mock.calls.at(-1)?.[0]).toMatchObject({ pullRequest: { repository: "acme/other", number: 43 } });
    });

    it("will not send the refused pick again before it is picked again", async () => {
      refuseWithMismatch();
      pickPullRequest(42, "acme/app");
      await expect(useWorkspaceStore.getState().createAndSendMessage("Review it", "gpt-5.5")).rejects.toBeInstanceOf(RpcError);
      createAndSend().mockClear();

      await expect(useWorkspaceStore.getState().createAndSendMessage("Review it", "gpt-5.5")).rejects.toThrow("Pick #42 again");

      expect(createAndSend()).not.toHaveBeenCalled();
    });
  });

  it("keeps the failed placeholder, not a draft, for any other failure", async () => {
    createAndSend().mockRejectedValue(new RpcError("GitHub is down", "pull_request_unreadable"));
    pickPullRequest(42, "acme/app");

    await expect(useWorkspaceStore.getState().createAndSendMessage("Review it", "gpt-5.5")).rejects.toBeInstanceOf(RpcError);

    expect(useWorkspaceStore.getState().threads).toHaveLength(1);
    expect(useWorkspaceStore.getState().threads[0]).toMatchObject({ clientPreparing: false, clientError: expect.stringContaining("GitHub is down") });
    expect(useThreadDraftStore.getState().drafts).toEqual({});
  });

  it("removing the pick takes the pull request out of the next send", async () => {
    const created = createMockThread({ id: "plain-thread", workspace_id: workspace.id });
    createAndSend().mockResolvedValue({ ...created, runtimeSnapshot: { threadId: created.id, turnExecutionId: null, phase: "running" } });
    pickPullRequest(42, "acme/app");

    useWorkspaceStore.getState().clearNewThreadPullRequest();
    // The composer fills the empty branch with the project's default before it sends.
    useWorkspaceStore.getState().setNewThreadBranch("main", null);
    await useWorkspaceStore.getState().createAndSendMessage("Keep this prompt", "gpt-5.5");

    const sent = createAndSend().mock.calls[0]?.[0];
    expect(sent).toMatchObject({ content: "Keep this prompt", branch: "main" });
    expect(sent?.pullRequest).toBeUndefined();
  });
});
