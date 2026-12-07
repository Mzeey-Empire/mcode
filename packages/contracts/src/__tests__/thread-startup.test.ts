import { describe, expect, it } from "vitest";
import {
  THREAD_STARTUP_TRANSCRIPT_ENTRY_MAX_CHARS,
  ThreadStartupSchema,
  ThreadStartupActionSchema,
  ThreadStartupStartInputSchema,
  ThreadStartupStepDetailSchema,
  ThreadStartupErrorSchema,
  ThreadStartupBlockSchema,
  ThreadStartupResolveInputSchema,
  ThreadStartupListResultSchema,
} from "../thread-startup.js";
import { createMockThreadStartup } from "../testing.js";

const startupId = "00000000-0000-4000-8000-000000000001";

describe("ThreadStartupResolveInputSchema", () => {
  it.each(["retry", "continue"])("accepts %s before a thread exists", (action) => {
    expect(ThreadStartupResolveInputSchema().parse({ startupId, action })).toEqual({ startupId, action });
  });

  it.each([
    { startupId: "not-a-uuid", action: "retry" },
    { startupId, action: "cancel" },
    { startupId },
    { startupId, action: "retry", threadId: startupId },
  ])("rejects invalid resolution %j", (input) => {
    expect(ThreadStartupResolveInputSchema().safeParse(input).success).toBe(false);
  });

  it("retains origin fetch details on a managed worktree", () => {
    const input = { startupId, workspaceId: "workspace-1", kind: "managed-worktree", fetch: { ref: "origin/main", branch: "main" } };
    expect(ThreadStartupStartInputSchema().parse(input)).toEqual(input);
  });
});

function directStartup() {
  return createMockThreadStartup({ startupId });
}

describe("ThreadStartupSchema", () => {
  it("retains a failure seen timestamp and rejects a malformed timestamp", () => {
    const failed = createMockThreadStartup({
      state: "failed",
      steps: [{ phase: "thread", state: "failed" }, { phase: "agent", state: "pending" }],
      error: { code: "CREATE_FAILED", message: "Thread creation failed", retryable: true },
    });
    const failureSeenAt = "2026-09-02T10:00:00.000Z";
    expect(ThreadStartupSchema().parse({ ...failed, failureSeenAt })).toEqual({ ...failed, failureSeenAt });
    expect(ThreadStartupSchema().safeParse({ ...failed, failureSeenAt: "yesterday" }).success).toBe(false);
  });

  it("accepts a recovery result with more than 100 startups", () => {
    const records = Array.from({ length: 103 }, () => createMockThreadStartup());
    expect(ThreadStartupListResultSchema().parse({ records })).toEqual({ records });
  });

  it.each([
    ["direct", ["thread", "agent"]],
    ["direct", ["thread", "fetch", "agent"]],
    ["managed-worktree", ["thread", "worktree", "setup", "agent"]],
    ["managed-worktree", ["thread", "fetch", "worktree", "setup", "agent"]],
    ["attached-worktree", ["thread", "worktree", "setup", "agent"]],
    ["pull-request-review", ["thread", "worktree", "agent"]],
  ])("accepts %s ordered phases %j and old records without details or times", (kind, phases) => {
    const record = { ...directStartup(), kind, steps: phases.map((phase) => ({ phase, state: "pending" })) };
    expect(ThreadStartupSchema().parse(record)).toEqual(record);
  });

  it.each([
    ["direct", ["thread", "agent", "fetch"]],
    ["managed-worktree", ["thread", "worktree", "fetch", "setup", "agent"]],
    ["managed-worktree", ["thread", "fetch", "fetch", "setup", "agent"]],
    ["attached-worktree", ["thread", "fetch", "worktree", "setup", "agent"]],
    ["pull-request-review", ["thread", "fetch", "worktree", "agent"]],
  ])("rejects %s invalid phases %j", (kind, phases) => {
    expect(ThreadStartupSchema().safeParse({
      ...directStartup(), kind, steps: phases.map((phase) => ({ phase, state: "pending" })),
    }).success).toBe(false);
  });

  it("parses timed step details and rejects detail on the wrong phase", () => {
    const record = {
      ...directStartup(), kind: "managed-worktree", state: "running", phase: "setup",
      steps: [
        { phase: "thread", state: "completed" },
        { phase: "fetch", state: "completed", detail: { phase: "fetch", ref: "pull/42/head", pullRequestNumber: 42, pullRequestRepository: "acme/widgets", branch: "feature/pr" } },
        { phase: "worktree", state: "completed", detail: { phase: "worktree", mode: "created", folderName: "checkout", path: "/checkout" } },
        { phase: "setup", state: "running", startedAt: "2026-09-02T10:00:01.000Z", detail: { phase: "setup", exitCode: 1 } },
        { phase: "agent", state: "pending" },
      ],
    };
    expect(ThreadStartupSchema().parse(record)).toEqual(record);
    expect(ThreadStartupSchema().safeParse({ ...record, steps: record.steps.map((step) =>
      step.phase === "setup" ? { ...step, detail: { phase: "fetch", ref: "origin/main" } } : step) }).success).toBe(false);
    expect(ThreadStartupStepDetailSchema().safeParse({ phase: "setup", script: "secret script" }).success).toBe(false);
  });

  it("bounds raw error and block details and validates fetch input", () => {
    const error = { code: "FETCH_FAILED", message: "Git fetch failed", retryable: true };
    const block = { code: "SETUP_FAILED", message: "Setup failed", actions: ["retry"] };
    expect(ThreadStartupErrorSchema().parse({ ...error, detail: "  fatal: offline  " }).detail).toBe("fatal: offline");
    expect(ThreadStartupBlockSchema().parse({ ...block, detail: "  last line  " }).detail).toBe("last line");
    for (const detail of [" ", "x".repeat(2_001)]) {
      expect(ThreadStartupErrorSchema().safeParse({ ...error, detail }).success).toBe(false);
      expect(ThreadStartupBlockSchema().safeParse({ ...block, detail }).success).toBe(false);
    }
    const input = { startupId, workspaceId: "workspace-1", kind: "direct", fetch: { ref: "origin/main" } };
    expect(ThreadStartupStartInputSchema().parse(input)).toEqual(input);
    expect(ThreadStartupStartInputSchema().safeParse({ ...input, kind: "attached-worktree" }).success).toBe(false);
    expect(ThreadStartupStartInputSchema().safeParse({ ...input, fetch: { ref: "x", pullRequestNumber: 0 } }).success).toBe(false);
    expect(ThreadStartupStartInputSchema().safeParse({ ...input, fetch: { ref: "x", pullRequestNumber: 1, pullRequestRepository: "not a repository" } }).success).toBe(false);
  });

  it("still parses a startup recorded before fetch details named a repository", () => {
    const record = {
      ...directStartup(), kind: "managed-worktree", state: "running", phase: "worktree",
      steps: [
        { phase: "thread", state: "completed" },
        { phase: "fetch", state: "completed", detail: { phase: "fetch", ref: "pull/42/head", pullRequestNumber: 42, branch: "feature/pr" } },
        { phase: "worktree", state: "running" },
        { phase: "setup", state: "pending" },
        { phase: "agent", state: "pending" },
      ],
    };
    expect(ThreadStartupSchema().parse(record)).toEqual(record);
  });

  it("rejects a completed state before its ordered final phase", () => {
    expect(ThreadStartupSchema().safeParse({
      ...directStartup(),
      state: "completed",
      steps: [
        { phase: "thread", state: "completed" },
        { phase: "agent", state: "pending" },
      ],
    }).success).toBe(false);
  });

  it("rejects output larger than the retained entry bound", () => {
    expect(ThreadStartupSchema().safeParse({
      ...directStartup(),
      transcript: [{
        phase: "thread",
        content: "x".repeat(THREAD_STARTUP_TRANSCRIPT_ENTRY_MAX_CHARS + 1),
        createdAt: "2026-09-02T10:00:00.000Z",
      }],
    }).success).toBe(false);
  });
});
describe("startup action projection", () => {
  it("fits every one of eight full-size scripts without retaining command text", () => {
    const actions = Array.from({ length: 8 }, (_, index) => ({
      actionId: `action-${index}`, scriptHash: "a".repeat(64), runId: null, outcome: "pending",
    }));
    const detail = { phase: "setup", actions };
    const record = {
      ...directStartup(), kind: "managed-worktree",
      steps: ["thread", "worktree", "setup", "agent"].map((phase) => ({
        phase, state: "pending", ...(phase === "setup" ? { detail } : {}),
      })),
    };
    expect(ThreadStartupSchema().parse(record)).toEqual(record);
    expect(ThreadStartupStepDetailSchema().safeParse({ ...detail, actions: [...actions, actions[0]] }).success).toBe(false);
    expect(ThreadStartupActionSchema().safeParse({ ...actions[0], script: "x".repeat(32768) }).success).toBe(false);
  });

  it("rejects invalid action ids, hashes, and oversized run identities", () => {
    const action = { actionId: "install", scriptHash: "a".repeat(64), runId: "run-1", outcome: "ready" };
    expect(ThreadStartupActionSchema().parse(action)).toEqual(action);
    for (const invalid of [{ actionId: "" }, { actionId: "a".repeat(257) }, { scriptHash: "x".repeat(64) }, { runId: "x".repeat(257) }]) {
      expect(ThreadStartupActionSchema().safeParse({ ...action, ...invalid }).success).toBe(false);
    }
  });
});
