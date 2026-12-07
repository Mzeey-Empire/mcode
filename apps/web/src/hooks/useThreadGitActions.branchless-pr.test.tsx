import { createMockThreadPullRequest, createMockThread } from "@mcode/contracts/testing";
import { renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Thread } from "@/transport";

const { mockUseBranchPr, mockUseHasCommitsAhead, mockWorkspaceSelector } = vi.hoisted(() => ({
  mockUseBranchPr: vi.fn().mockReturnValue(null),
  mockUseHasCommitsAhead: vi.fn().mockReturnValue(null),
  mockWorkspaceSelector: vi.fn(),
}));

vi.mock("@/hooks/useBranchPr", () => ({
  useBranchPr: (...args: unknown[]) => mockUseBranchPr(...args),
}));

vi.mock("@/hooks/useHasCommitsAhead", () => ({
  useHasCommitsAhead: (...args: unknown[]) => mockUseHasCommitsAhead(...args),
}));

vi.mock("@/features/projects/state/workspaceStore", () => {
  const store = Object.assign(
    vi.fn((selector: (state: unknown) => unknown) => mockWorkspaceSelector(selector)),
    { setState: vi.fn(), getState: vi.fn() },
  );
  return { useWorkspaceStore: store };
});

vi.mock("@/features/links/open-link", () => ({
  openLink: vi.fn(),
}));

import { useThreadGitActions } from "./useThreadGitActions";

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return createMockThread({
    id: "thread-1",
    workspace_id: "ws-1",
    title: "Test Thread",
    status: "active",
    mode: "worktree",
    worktree_path: "/repo/.worktrees/test",
    branch: "feat/test",
    checkout_state: "named",
    base_branch: null,
    worktree_managed: true,
    
    provider: "claude",
    ...overrides,
  });
}

function seedWorkspace(prUrlsByThreadId: Record<string, string> = {}) {
  mockWorkspaceSelector.mockImplementation((selector: (state: unknown) => unknown) =>
    selector({
      workspaces: [{ id: "ws-1", path: "/repo" }],
      prUrlsByThreadId,
      linkChecks: {},
    }),
  );
}

beforeEach(() => {
  mockUseBranchPr.mockReset().mockReturnValue(null);
  mockUseHasCommitsAhead.mockClear();
  seedWorkspace();
});

describe("useThreadGitActions branchless PR gates", () => {
  it("does not poll PR or commits-ahead state while the worktree is branchless", () => {
    renderHook(() =>
      useThreadGitActions(
        makeThread({
          branch: "main",
          checkout_state: "branchless",
          base_branch: "main",
        }),
      ),
    );

    expect(mockUseBranchPr).toHaveBeenCalledWith(null, "/repo");
    expect(mockUseHasCommitsAhead).toHaveBeenCalledWith("", null, undefined);
  });

  it("activates polling after the thread has a named checkout", () => {
    renderHook(() =>
      useThreadGitActions(
        makeThread({
          branch: "feat/issue-801",
          checkout_state: "named",
          base_branch: null,
        }),
      ),
    );

    expect(mockUseBranchPr).toHaveBeenCalledWith("feat/issue-801", "/repo");
    expect(mockUseHasCommitsAhead).toHaveBeenCalledWith(
      "ws-1",
      "feat/issue-801",
      "thread-1",
    );
  });
});

describe("useThreadGitActions PR title", () => {
  it("uses the ranked primary link when a branch poll returns another linked PR", () => {
    mockUseBranchPr.mockReturnValue({ number: 10, title: "Old PR", url: "https://github.com/o/r/pull/10", state: "MERGED" });
    const { result } = renderHook(() => useThreadGitActions(makeThread({ pull_requests: [
      createMockThreadPullRequest({ number: 10, state: "merged", url: "https://github.com/o/r/pull/10" }),
      createMockThreadPullRequest({ number: 20, state: "draft", url: "https://github.com/o/r/pull/20" }),
    ] })));
    expect(result.current.pr).toEqual({ number: 20, state: "draft", url: "https://github.com/o/r/pull/20" });
  });

  it("titles the PR row from the polled branch PR", () => {
    mockUseBranchPr.mockReturnValue({
      number: 12,
      title: "Resize the sidebar",
      url: "https://github.com/acme/app/pull/12",
      state: "OPEN",
    });
    const { result } = renderHook(() => useThreadGitActions(makeThread({ branch: "feat/sidebar" })));

    expect(result.current.openPrDetail).toEqual({ title: "Resize the sidebar" });
  });

  it("has no title for a PR this client created before the next poll", () => {
    seedWorkspace({ "thread-1": "https://github.com/acme/app/pull/13" });
    const { result } = renderHook(() =>
      useThreadGitActions(makeThread({ branch: "feat/sidebar", pull_requests: [createMockThreadPullRequest({ number: 13, state: "open", url: "https://github.com/acme/app/pull/13", repository: "acme/app" })] })),
    );

    expect(result.current.pr).toEqual({ number: 13, url: "https://github.com/acme/app/pull/13", state: "open" });
    expect(result.current.openPrDetail).toBeNull();
  });
});
