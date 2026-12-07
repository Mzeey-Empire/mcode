import { describe, expect, it, vi } from "vitest";
import type { ApprovalReviewMode } from "@mcode/contracts/models/enums";
import type { SelectedTextComment } from "@mcode/contracts/models/selected-text-comment";
import type { SelectedTextCommentEditorDraft } from "@/stores/composerDraftStore";
import { createDefaultComposerAgentSelection } from "../draft/composer-selection-state";
import type { ComposerExecutionTargetController } from "../execution/useComposerExecutionTarget";
import type { PreparedComposerSubmission } from "./composer-submission-types";

const workspaceActions = vi.hoisted(() => ({
  createAndSendMessage: vi.fn(),
  branchThread: vi.fn(),
}));

vi.mock("@/features/projects/state/workspaceStore", () => ({
  useWorkspaceStore: {
    getState: () => workspaceActions,
  },
}));

import { dispatchComposerTarget } from "./composer-submission-routes";

const comments: SelectedTextComment[] = [{
  id: "11111111-1111-4111-8111-111111111111",
  displayNumber: 1,
  source: {
    threadId: "thread-1",
    messageId: "message-1",
    sourceRole: "assistant",
    start: 0,
    end: 5,
    quote: "focus",
  },
  note: "Explain this choice.",
  mentions: [],
}];

const editor: SelectedTextCommentEditorDraft = {
  source: comments[0]!.source,
  note: "Unsaved addition.",
  mentions: [],
  escapeWarned: false,
  outsideWarned: false,
  anchor: "card",
};

function submission(
  content: string,
  selectedTextComments: SelectedTextComment[],
  selectedTextCommentEditor?: SelectedTextCommentEditorDraft,
  approvalReviewMode: ApprovalReviewMode = "manual",
): PreparedComposerSubmission {
  return {
    currentDiffComments: [],
    currentFileComments: [],
    currentBrowserNotePages: [],
    planCommentIds: [],
    snapshot: {
      revision: 1,
      rawInput: content,
      mentions: [],
      selectedTextComments,
      selectedTextCommentEditor,
      attachments: [],
      selection: { ...createDefaultComposerAgentSelection(), approvalReviewMode },
      goalPending: false,
    },
    prepared: { content, displayContent: content, browserCaptures: [] },
    trimmed: content.trim(),
    attachmentMetas: [],
  };
}

function execution(target: ComposerExecutionTargetController["target"]): ComposerExecutionTargetController {
  return {
    target,
    mode: target.mode,
    isGitRepo: false,
    needsWorkspace: false,
    isStaleWorktree: false,
    selectedWorktree: null,
    newThreadBranch: "main",
    newThreadBranchSource: "branch",
    branchExecMode: "direct",
    branchTargetBranch: "main",
    branchWorktreePath: null,
    branchWorktreeIsDetached: false,
    targetPending: false,
    pullRequestProblem: null,
    setMode: vi.fn(),
    setBranchMode: vi.fn(),
    setNewThreadMode: vi.fn(),
    setNewThreadBranch: vi.fn(),
    setNewThreadBranchFromPullRequest: vi.fn(),
  };
}

describe("dispatchComposerTarget selected-text comments", () => {
  it("preserves Claude Fast in the submission payload", async () => {
    workspaceActions.createAndSendMessage.mockResolvedValue({ id: "thread-fast" });
    const target = { kind: "new-thread" as const, mode: "direct" as const, branch: "main", branchSource: "branch" as const, branchRemote: null, hasWorktree: false };
    const prepared = submission("Fast please", []);
    prepared.snapshot.selection = { ...prepared.snapshot.selection, provider: "claude", fastMode: true };
    await dispatchComposerTarget({ workspaceId: "workspace-1", target, execution: execution(target), submission: prepared });
    const payload = workspaceActions.createAndSendMessage.mock.lastCall;
    expect(payload?.[5]).toBe("claude");
    expect(payload?.[8]).toBe(true);
  });
  it("transfers a full new-thread draft to the optimistic placeholder", async () => {
    workspaceActions.createAndSendMessage.mockResolvedValue({ id: "thread-2" });
    const target = { kind: "new-thread" as const, mode: "direct" as const, branch: "main", branchSource: "branch" as const, branchRemote: null, hasWorktree: false };

    await dispatchComposerTarget({
      workspaceId: "workspace-1",
      target,
      execution: execution(target),
      submission: submission("", comments, editor, "automatic"),
    });

    expect(workspaceActions.createAndSendMessage).toHaveBeenCalledWith(
      "",
      expect.any(String),
      expect.anything(),
      undefined,
      expect.anything(),
      expect.any(String),
      expect.anything(),
      undefined,
      undefined,
      "",
      [],
      undefined,
      undefined,
      expect.anything(),
      comments,
      expect.objectContaining({
        input: "",
        selectedTextComments: comments,
        selectedTextCommentEditor: editor,
        attachments: [],
      }),
      "automatic",
      undefined,
      undefined,
    );
  });

  it("transfers a branch draft with saved cards and an open editor", async () => {
    workspaceActions.branchThread.mockResolvedValue({ id: "thread-2" });
    const target = { kind: "branch" as const, mode: "direct" as const, branch: "main", worktreePath: null, worktreeIsDetached: false };

    await dispatchComposerTarget({
      threadId: "thread-1",
      branchFromMessageId: "message-1",
      target,
      execution: execution(target),
      submission: submission("Continue from this point.", comments, editor),
    });

    expect(workspaceActions.branchThread).toHaveBeenCalledWith(expect.objectContaining({
      content: "Continue from this point.",
      selectedTextComments: comments,
      composerDraft: expect.objectContaining({
        input: "Continue from this point.",
        selectedTextComments: comments,
        selectedTextCommentEditor: editor,
      }),
    }));
  });

  it("retains a direct pull request target before dispatch", async () => {
    workspaceActions.createAndSendMessage.mockResolvedValue({ id: "thread-2" });
    const target = {
      kind: "new-thread" as const,
      mode: "direct" as const,
      branch: "contributor/review",
      branchSource: "pr" as const,
      branchRemote: null,
      pullRequest: { number: 42, repository: "acme/app", rejected: false },
      hasWorktree: false,
    };
    const controller = execution(target);

    await dispatchComposerTarget({
      workspaceId: "workspace-1",
      target,
      execution: controller,
      submission: submission("Review this pull request.", []),
    });

    expect(controller.setNewThreadBranch).not.toHaveBeenCalled();
    expect(controller.setNewThreadBranchFromPullRequest).toHaveBeenCalledWith(
      "contributor/review",
      expect.objectContaining({ number: 42, repository: "acme/app" }),
    );
    expect(vi.mocked(controller.setNewThreadBranchFromPullRequest).mock.invocationCallOrder[0])
      .toBeLessThan(workspaceActions.createAndSendMessage.mock.invocationCallOrder.at(-1)!);
  });

  it("keeps the remote of a remote-only branch pick before dispatch", async () => {
    workspaceActions.createAndSendMessage.mockResolvedValue({ id: "thread-2" });
    const target = {
      kind: "new-thread" as const,
      mode: "worktree" as const,
      branch: "origin/feature/x",
      branchSource: "branch" as const,
      branchRemote: "origin",
      hasWorktree: false,
    };
    const controller = execution(target);

    await dispatchComposerTarget({
      workspaceId: "workspace-1",
      target,
      execution: controller,
      submission: submission("Start from the remote branch.", []),
    });

    expect(controller.setNewThreadBranchFromPullRequest).not.toHaveBeenCalled();
    expect(vi.mocked(controller.setNewThreadBranch).mock.invocationCallOrder[0])
      .toBeLessThan(workspaceActions.createAndSendMessage.mock.invocationCallOrder.at(-1)!);
  });
});

describe("dispatchComposerTarget fork branch", () => {
  it("sends the picked branch as the base of a detached existing worktree", async () => {
    workspaceActions.branchThread.mockResolvedValue({ id: "thread-2" });
    const target = {
      kind: "branch" as const,
      mode: "existing-worktree" as const,
      branch: "release/1.2",
      worktreePath: "/repo/.worktrees/detached",
      worktreeIsDetached: true,
    };

    await dispatchComposerTarget({
      threadId: "thread-1",
      branchFromMessageId: "message-1",
      target,
      execution: execution(target),
      submission: submission("Continue here.", []),
    });

    expect(workspaceActions.branchThread).toHaveBeenCalledWith(expect.objectContaining({
      mode: "existing-worktree",
      branch: "release/1.2",
      existingWorktreePath: "/repo/.worktrees/detached",
      existingWorktreeBaseBranch: "release/1.2",
    }));
  });

  it("sends no base branch for a worktree that has its own branch", async () => {
    workspaceActions.branchThread.mockResolvedValue({ id: "thread-2" });
    const target = {
      kind: "branch" as const,
      mode: "existing-worktree" as const,
      branch: "feature/login",
      worktreePath: "/repo/.worktrees/login",
      worktreeIsDetached: false,
    };

    await dispatchComposerTarget({
      threadId: "thread-1",
      branchFromMessageId: "message-1",
      target,
      execution: execution(target),
      submission: submission("Continue here.", []),
    });

    expect(workspaceActions.branchThread).toHaveBeenCalledWith(expect.objectContaining({
      branch: "feature/login",
      existingWorktreeBaseBranch: undefined,
    }));
  });
});
