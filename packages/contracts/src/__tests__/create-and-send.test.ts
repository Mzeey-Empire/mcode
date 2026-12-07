import { describe, expect, it } from "vitest";
import { CreateAndSendSchema } from "../ws/methods.js";

const command = { workspaceId: "workspace-1", content: "Build", model: "test-model" };
const pullRequest = { repository: "acme/widgets", number: 42 };

describe("CreateAndSendSchema", () => {
  it.each([undefined, "", "   "])("rejects mode worktree without branch (%j)", (branch) => {
    const result = CreateAndSendSchema().safeParse({ ...command, mode: "worktree", branch });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.issues.map((issue) => issue.path)).toEqual([["branch"]]);
  });

  it("accepts an existing worktree without a branch, since its checkout names it", () => {
    const input = { ...command, mode: "worktree", existingWorktreePath: "/checkout" };
    expect(CreateAndSendSchema().parse(input)).toEqual(input);
  });

  it("rejects an empty existing worktree path instead of treating it as a new worktree", () => {
    const result = CreateAndSendSchema().safeParse({ ...command, mode: "worktree", existingWorktreePath: "" });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.issues.map((issue) => issue.path)).toEqual([["existingWorktreePath"]]);
  });

  it("accepts worktree and branch with start from origin", () => {
    const input = { ...command, mode: "worktree", branch: "main", startFromOrigin: true };
    expect(CreateAndSendSchema().parse(input)).toEqual(input);
  });

  it.each([
    [{ mode: "direct" }, "mode"],
    [{ mode: undefined }, "mode"],
    [{ pullRequest }, "pullRequest"],
    [{ existingWorktreePath: "/checkout" }, "existingWorktreePath"],
    [{ parentThreadId: "parent" }, "parentThreadId"],
  ])("rejects incompatible start from origin input %j", (overrides, path) => {
    const result = CreateAndSendSchema().safeParse({
      ...command, mode: "worktree", branch: "main", startFromOrigin: true, ...overrides,
    });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.issues.map((issue) => issue.path)).toEqual([[path]]);
  });

  it("carries a picked pull request with its repository", () => {
    const input = { ...command, mode: "worktree", branch: "feature/pr", pullRequest };
    expect(CreateAndSendSchema().parse(input)).toEqual(input);
  });

  it.each([
    ["a number alone", 42],
    ["a repository without a number", { repository: "acme/widgets" }],
    ["a repository that is not owner/name", { repository: "widgets", number: 42 }],
    ["a repository with a path escape", { repository: "acme/../widgets", number: 42 }],
    ["a zero number", { repository: "acme/widgets", number: 0 }],
    ["an unknown field", { ...pullRequest, url: "https://example.com" }],
  ])("rejects a pull request pick with %s", (_label, pick) => {
    const result = CreateAndSendSchema().safeParse({ ...command, mode: "worktree", branch: "feature/pr", pullRequest: pick });
    expect(result.success).toBe(false);
  });

  it.each([
    [{ existingWorktreePath: "/checkout" }, "existingWorktreePath"],
    [{ parentThreadId: "parent" }, "parentThreadId"],
  ])("rejects a pull request pick beside %j, which cannot carry it", (overrides, path) => {
    const result = CreateAndSendSchema().safeParse({
      ...command, mode: "worktree", branch: "feature/pr", pullRequest, ...overrides,
    });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.issues.map((issue) => issue.path)).toEqual([[path]]);
  });

  it("keeps origin optional and permits direct starts without a branch", () => {
    expect(CreateAndSendSchema().parse(command)).toEqual(command);
    const direct = { ...command, mode: "direct", startFromOrigin: false };
    expect(CreateAndSendSchema().parse(direct)).toEqual(direct);
  });
});
