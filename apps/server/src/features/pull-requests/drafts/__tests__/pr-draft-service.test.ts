import "reflect-metadata";
import { describe, it, expect, beforeEach, vi } from "vitest";

const { mockComplete, mockExistsSync, mockReadFileSync, mockStatSync } = vi.hoisted(() => ({
  mockComplete: vi.fn(),
  mockExistsSync: vi.fn().mockReturnValue(false),
  mockReadFileSync: vi.fn(),
  mockStatSync: vi.fn().mockReturnValue({ size: 1024 }),
}));

vi.mock("node:fs", () => ({
  existsSync: mockExistsSync,
  readFileSync: mockReadFileSync,
  statSync: mockStatSync,
  mkdirSync: vi.fn(),
}));

vi.mock("@mcode/shared", () => ({
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

import { PrDraftService } from "../pr-draft-service.js";

describe("PrDraftService", () => {
  let service: PrDraftService;
  const mockGitService = {
    listCommits: vi.fn(),
    readBranchComparisonDiffStat: vi.fn(),
    getCurrentBranch: vi.fn(),
    getCurrentBranchAt: vi.fn(),
    resolveWorkingDir: vi.fn(),
  };
  const mockMessageRepo = {
    listByThread: vi.fn(),
  };
  const mockWorkspaceRepo = {
    findById: vi.fn(),
  };
  const mockThreadRepo = {
    findById: vi.fn(),
  };
  const mockUtilityCompletion = {
    complete: vi.fn(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    // Default: delegate complete() to the underlying mockComplete fn for easy assertion
    mockUtilityCompletion.complete.mockImplementation(async (prompt: string, cwd: string) => {
      const text = await mockComplete(prompt, "utility-model", cwd);
      return { text, model: "utility-model" };
    });
    // Default: direct thread in workspace ws-1
    mockThreadRepo.findById.mockReturnValue({
      id: "thread-1",
      workspace_id: "ws-1",
      mode: "direct",
      worktree_path: null,
    });
    mockGitService.resolveWorkingDir.mockReturnValue("/repo");
    mockGitService.getCurrentBranchAt.mockReturnValue("feat/add-widget");
    service = new PrDraftService(
      mockGitService as any,
      mockGitService as any,
      mockGitService as any,
      mockMessageRepo as any,
      mockWorkspaceRepo as any,
      mockThreadRepo as any,
      mockUtilityCompletion as any,
    );
  });

  it("generates draft from commit history and conversation", async () => {
    mockWorkspaceRepo.findById.mockReturnValue({ path: "/repo" });
    mockGitService.listCommits.mockResolvedValue([
      { message: "feat: add widget", sha: "abc123" },
    ]);
    mockGitService.readBranchComparisonDiffStat.mockResolvedValue("2 files changed, 50 insertions(+)");
    mockMessageRepo.listByThread.mockReturnValue({
      messages: [
        { role: "user", content: "Add a widget to the dashboard" },
        { role: "assistant", content: "I will create a widget component." },
      ],
      hasMore: false,
    });
    mockComplete.mockResolvedValue(JSON.stringify({
      title: "feat: add dashboard widget",
      body: "## What\nAdded a widget\n\n## Why\nUser requested dashboard widget\n\n## Key Changes\n- Added widget component",
    }));

    const result = await service.generateDraft("ws-1", "thread-1", "main");

    expect(result.title).toBe("feat: add dashboard widget");
    expect(result.body).toContain("## What");
    expect(mockUtilityCompletion.complete).toHaveBeenCalledWith(
      expect.stringContaining("Generate a pull request title"),
      "/repo",
      { purpose: "pr-draft", threadId: "thread-1" },
    );
  });

  it("falls back to commit-only when AI fails", async () => {
    mockWorkspaceRepo.findById.mockReturnValue({ path: "/repo" });
    mockGitService.listCommits.mockResolvedValue([
      { message: "feat: add widget", sha: "abc123" },
      { message: "fix: widget sizing", sha: "def456" },
    ]);
    mockGitService.readBranchComparisonDiffStat.mockResolvedValue("3 files changed");
    mockMessageRepo.listByThread.mockReturnValue({
      messages: [],
      hasMore: false,
    });
    mockComplete.mockRejectedValue(new Error("API key invalid"));

    const result = await service.generateDraft("ws-1", "thread-1", "main");

    expect(result.title).toBe("feat: add widget");
    expect(result.body).toContain("feat: add widget");
    expect(result.body).toContain("fix: widget sizing");
  });

  it("retries log without range when baseBranch does not exist in repo", async () => {
    mockWorkspaceRepo.findById.mockReturnValue({ path: "/repo" });
    mockGitService.getCurrentBranchAt.mockReturnValue("master");
    mockGitService.listCommits
      .mockRejectedValueOnce(
        new Error(
          "Command failed: git log main..master fatal: ambiguous argument 'main..master': unknown revision",
        ),
      )
      .mockResolvedValueOnce([{ message: "feat: add widget", sha: "abc123" }]);
    mockGitService.readBranchComparisonDiffStat.mockResolvedValue("2 files changed");
    mockMessageRepo.listByThread.mockReturnValue({ messages: [], hasMore: false });
    mockComplete.mockResolvedValue(JSON.stringify({
      title: "feat: add widget",
      body: "## What\nAdded widget",
    }));

    const result = await service.generateDraft("ws-1", "thread-1", "main");

    expect(result.title).toBe("feat: add widget");
    expect(mockGitService.listCommits).toHaveBeenCalledTimes(2);
    expect(mockGitService.listCommits).toHaveBeenNthCalledWith(1, "ws-1", "master", 50, "main", "/repo");
    expect(mockGitService.listCommits).toHaveBeenNthCalledWith(2, "ws-1", "master", 50, undefined, "/repo");
  });

  it("uses repo PR template when available", async () => {
    mockWorkspaceRepo.findById.mockReturnValue({ path: "/repo" });
    mockGitService.listCommits.mockResolvedValue([
      { message: "feat: thing", sha: "aaa" },
    ]);
    mockGitService.readBranchComparisonDiffStat.mockResolvedValue("1 file changed");
    mockMessageRepo.listByThread.mockReturnValue({
      messages: [],
      hasMore: false,
    });
    mockExistsSync.mockImplementation((p: string) =>
      String(p).includes("PULL_REQUEST_TEMPLATE"),
    );
    mockReadFileSync.mockReturnValue(
      "## Summary\n\n## Testing\n\n## Screenshots\n",
    );
    mockComplete.mockResolvedValue(JSON.stringify({
      title: "feat: thing",
      body: "## Summary\nDid thing\n\n## Testing\nUnit tests\n\n## Screenshots\nN/A",
    }));

    await service.generateDraft("ws-1", "thread-1", "main");

    const promptArg = mockComplete.mock.calls[0][0];
    expect(promptArg).toContain("## Summary");
  });

  it("uses worktree path for git operations when thread is in worktree mode", async () => {
    const worktreePath = "/worktrees/feat-my-feature";
    mockThreadRepo.findById.mockReturnValue({
      id: "thread-wt",
      workspace_id: "ws-1",
      mode: "worktree",
      worktree_path: worktreePath,
    });
    mockGitService.resolveWorkingDir.mockReturnValue(worktreePath);
    mockGitService.getCurrentBranchAt.mockReturnValue("feat/my-feature");
    mockWorkspaceRepo.findById.mockReturnValue({ path: "/repo" });
    mockGitService.listCommits.mockResolvedValue([{ message: "feat: my feature", sha: "aaa" }]);
    mockGitService.readBranchComparisonDiffStat.mockResolvedValue("1 file changed");
    mockMessageRepo.listByThread.mockReturnValue({ messages: [], hasMore: false });
    mockComplete.mockResolvedValue(JSON.stringify({ title: "feat: my feature", body: "body" }));

    await service.generateDraft("ws-1", "thread-wt", "main");

    // resolveWorkingDir must be called with the worktree arguments
    expect(mockGitService.resolveWorkingDir).toHaveBeenCalledWith("/repo", "worktree", worktreePath);
    // Branch detection and diff must use the worktree path, not the workspace root
    expect(mockGitService.getCurrentBranchAt).toHaveBeenCalledWith(worktreePath);
    expect(mockGitService.readBranchComparisonDiffStat).toHaveBeenCalledWith(worktreePath, "main", "feat/my-feature");
    // complete() must also receive the worktree path as cwd
    expect(mockUtilityCompletion.complete).toHaveBeenCalledWith(expect.any(String), worktreePath, { purpose: "pr-draft", threadId: "thread-wt" });
  });

  it("uses workspace root for git operations when thread is in direct mode", async () => {
    mockWorkspaceRepo.findById.mockReturnValue({ path: "/repo" });
    mockGitService.listCommits.mockResolvedValue([{ message: "fix: thing", sha: "bbb" }]);
    mockGitService.readBranchComparisonDiffStat.mockResolvedValue("1 file changed");
    mockMessageRepo.listByThread.mockReturnValue({ messages: [], hasMore: false });
    mockComplete.mockResolvedValue(JSON.stringify({ title: "fix: thing", body: "body" }));

    await service.generateDraft("ws-1", "thread-1", "main");

    expect(mockGitService.resolveWorkingDir).toHaveBeenCalledWith("/repo", "direct", null);
    expect(mockGitService.getCurrentBranchAt).toHaveBeenCalledWith("/repo");
    expect(mockGitService.readBranchComparisonDiffStat).toHaveBeenCalledWith("/repo", "main", "feat/add-widget");
  });

  it("throws when thread is not found", async () => {
    mockThreadRepo.findById.mockReturnValue(null);

    await expect(service.generateDraft("ws-1", "missing-thread", "main")).rejects.toThrow(
      "Thread missing-thread not found",
    );
  });

  it("throws when repository is in detached HEAD state", async () => {
    mockGitService.getCurrentBranchAt.mockReturnValue("HEAD");
    mockWorkspaceRepo.findById.mockReturnValue({ path: "/repo" });

    await expect(service.generateDraft("ws-1", "thread-1", "main")).rejects.toThrow(
      /detached HEAD/i,
    );
  });

  it("throws when thread does not belong to the requested workspace", async () => {
    mockThreadRepo.findById.mockReturnValue({
      id: "thread-1",
      workspace_id: "ws-other",
      mode: "direct",
      worktree_path: null,
    });

    await expect(service.generateDraft("ws-1", "thread-1", "main")).rejects.toThrow(
      "Thread thread-1 does not belong to workspace ws-1",
    );
  });

  it("delegates provider and model resolution to UtilityCompletionService", async () => {
    // Provider/model resolution is entirely owned by UtilityCompletionService.
    // Utility request identity belongs to the server, independently of the selected provider.
    mockWorkspaceRepo.findById.mockReturnValue({ path: "/repo" });
    mockGitService.listCommits.mockResolvedValue([{ message: "feat: thing", sha: "aaa" }]);
    mockGitService.readBranchComparisonDiffStat.mockResolvedValue("1 file changed");
    mockMessageRepo.listByThread.mockReturnValue({ messages: [], hasMore: false });
    mockComplete.mockResolvedValue(JSON.stringify({ title: "feat: thing", body: "body" }));

    await service.generateDraft("ws-1", "thread-1", "main");

    expect(mockUtilityCompletion.complete).toHaveBeenCalledWith(
      expect.stringContaining("Generate a pull request title"),
      "/repo",
      { purpose: "pr-draft", threadId: "thread-1" },
    );
  });

  describe("parseCompletionDraft (via generateWithAI)", () => {
    beforeEach(() => {
      mockWorkspaceRepo.findById.mockReturnValue({ path: "/repo" });
      mockGitService.listCommits.mockResolvedValue([{ message: "feat: x", sha: "aaa" }]);
      mockGitService.readBranchComparisonDiffStat.mockResolvedValue("1 file changed");
      mockMessageRepo.listByThread.mockReturnValue({ messages: [], hasMore: false });
    });

    it("throws when AI response contains no JSON object", async () => {
      mockComplete.mockResolvedValue("Here is your PR draft: title is great");

      await expect(service.generateDraft("ws-1", "thread-1", "main")).rejects.toThrow(
        "AI response contained no valid JSON",
      );
    });

    it("throws when AI JSON is missing the title field", async () => {
      mockComplete.mockResolvedValue(JSON.stringify({ body: "some body" }));

      await expect(service.generateDraft("ws-1", "thread-1", "main")).rejects.toThrow(
        /title/,
      );
    });

    it("throws when AI JSON is missing the body field", async () => {
      mockComplete.mockResolvedValue(JSON.stringify({ title: "feat: x" }));

      await expect(service.generateDraft("ws-1", "thread-1", "main")).rejects.toThrow(
        /body/,
      );
    });
  });
});
