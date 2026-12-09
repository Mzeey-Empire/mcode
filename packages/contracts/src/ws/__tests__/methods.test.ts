import { createMockThread } from "@mcode/contracts/testing";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import { MAX_THREAD_SUBSCRIPTIONS, WS_METHODS, type WsMethodName } from "../methods.js";

const automaticSetupMethod: WsMethodName = "workspace.environment.automaticSetup.retry";
// @ts-expect-error WebSocket method names remain a closed compile-time union.
const unknownMethod: WsMethodName = "workspace.environment.automaticSetup.unknown";
void automaticSetupMethod;
void unknownMethod;

type WireParams<Method extends WsMethodName> = z.output<ReturnType<typeof WS_METHODS>[Method]["params"]>;

// @ts-expect-error Management params must retain their concrete schema type through both contract helpers.
const invalidProfileDelete: WireParams<"terminal.profile.delete"> = { profileIdd: "x" };
// @ts-expect-error Classic Terminal params must reject misspelled session identifiers.
const invalidTerminalWrite: WireParams<"terminal.write"> = { ptyIdd: "x", data: "input" };
// @ts-expect-error Push subscriptions must require the contract's thread identifier.
const invalidThreadSubscription: WireParams<"push.subscribeThread"> = { threadIdd: "x" };
void invalidProfileDelete;
void invalidTerminalWrite;
void invalidThreadSubscription;

describe("workspace move WebSocket contracts", () => {
  it("parses project move cancellation requests and results", () => {
    const method = WS_METHODS()["thread.cancelProjectMove"];
    expect(method.params.parse({ operationId: "move-1" })).toEqual({ operationId: "move-1" });
    expect(method.params.safeParse({ operationId: 1 }).success).toBe(false);
    expect(method.result.parse({ cancelled: true })).toEqual({ cancelled: true });
    expect(method.result.parse({ cancelled: false })).toEqual({ cancelled: false });
    expect(method.result.safeParse({ cancelled: "true" }).success).toBe(false);
  });

  it.each([
    [{ status: "failed" }, { copy: null }],
    [{ status: "rollback-pending", markerPath: null }, { copyPath: "D:/projects/.mcode-copy-op-1" }],
  ] as const)("requires a cause and copy information on a %j receipt", (receipt, copyInfo) => {
    const schema = WS_METHODS()["workspace.move.status"].result;
    const frame = { operationId: "move-1", revision: 2, phase: "done", copiedBytes: null, totalBytes: null };
    const result = { ...receipt, error: "Destination access was refused" };
    const cause = { kind: "permission" };

    expect(schema.safeParse({ ...frame, result: { ...result, ...copyInfo } }).success).toBe(false);
    expect(schema.safeParse({ ...frame, result: { ...result, cause } }).success).toBe(false);
    const complete = { ...frame, result: { ...result, cause, ...copyInfo } };
    expect(schema.parse(complete)).toEqual(complete);
  });
});

describe("thread switching WebSocket contracts", () => {
  it("bounds Last turn identities and preserves the settled-only request", () => {
    const comparison = WS_METHODS()["turnDiff.getComparison"].params;
    expect(comparison.parse({ threadId: "t".repeat(256), includeLive: false })).toEqual({ threadId: "t".repeat(256), includeLive: false });
    const file = WS_METHODS()["turnDiff.getFileDiff"].params;
    const valid = { threadId: "thread-1", comparisonId: "c".repeat(512), filePath: "a.txt" };
    expect(file.parse(valid)).toEqual(valid);
    for (const threadId of ["", "t".repeat(257)]) expect(comparison.safeParse({ threadId }).success).toBe(false);
    for (const comparisonId of ["", "c".repeat(513)]) expect(file.safeParse({ ...valid, comparisonId }).success).toBe(false);
  });
  it("keeps WebSocket methods closed at runtime", () => {
    expect(WS_METHODS()).toHaveProperty("workspace.environment.automaticSetup.retry");
    expect(WS_METHODS()).not.toHaveProperty("workspace.environment.automaticSetup.unknown");
  });

  it("requires an authoritative runtime snapshot for the first-turn result", () => {
    const method = WS_METHODS()["agent.createAndSend"];
    const thread = createMockThread({
      id: "thread-1",
      workspace_id: "workspace-1",
      title: "First turn",
      status: "active",
      mode: "direct",
      branch: "main",
      checkout_state: "named",
      created_at: "2026-08-01T00:00:00.000Z",
      updated_at: "2026-08-01T00:00:00.000Z",
      model: "gpt-5.5",
      provider: "codex",
    });

    expect(method.result.safeParse(thread).success).toBe(false);
    expect(method.result.safeParse({
      ...thread,
      runtimeSnapshot: {
        threadId: "thread-1",
        turnExecutionId: "00000000-0000-4000-8000-000000000001",
        phase: "running",
      },
    }).success).toBe(true);
  });

  it("registers bounded conversation.tail params and result", () => {
    const method = WS_METHODS()["conversation.tail"];

    expect(method.params.safeParse({ threadId: "thread-1", limit: 2 }).success).toBe(true);
    expect(method.params.safeParse({ threadId: "thread-1", limit: 3 }).success).toBe(false);
    expect(method.result.safeParse({ messages: [], hasMore: false }).success).toBe(true);
  });

  it("replaces the complete desired subscription set atomically", () => {
    const method = WS_METHODS()["push.setThreadSubscriptions"];

    expect(method.params.safeParse({ threadIds: ["thread-1", "thread-2"] }).success).toBe(true);
    expect(method.params.safeParse({ threadIds: ["thread-1", "thread-1"] }).success).toBe(false);
    expect(method.params.safeParse({ threadIds: Array.from({ length: MAX_THREAD_SUBSCRIPTIONS + 1 }, (_, index) => `thread-${index}`) }).success).toBe(false);
    expect(method.params.safeParse({ threadIds: [""] }).success).toBe(false);
    expect(method.params.safeParse({
      threadIds: ["thread-1"],
      revisions: {
        "thread-1": { conversationRevision: 4, rosterRevision: 2 },
      },
    }).success).toBe(true);
    expect(method.params.safeParse({
      threadIds: ["thread-1"],
      revisions: {
        "thread-1": { conversationRevision: -1, rosterRevision: 2 },
      },
    }).success).toBe(false);
    expect(method.params.safeParse({
      threadIds: ["thread-1"],
      revisions: Object.fromEntries(
        Array.from({ length: MAX_THREAD_SUBSCRIPTIONS + 1 }, (_, index) => [
          `thread-${index}`,
          { conversationRevision: 0, rosterRevision: 0 },
        ]),
      ),
    }).success).toBe(false);
  });

  it.each([
    { liveShown: true, valid: true },
    { liveShown: false, valid: false },
    { liveShown: "yes", valid: false },
    { liveShown: 1, valid: false },
  ])("accepts only a raised live-text claim on a progress cursor ($liveShown)", ({ liveShown, valid }) => {
    const method = WS_METHODS()["push.setThreadSubscriptions"];
    expect(method.params.safeParse({ threadIds: ["thread-1"],
      progressCursors: { "thread-1": { epoch: "runtime-epoch", sequence: 4, liveShown } } }).success).toBe(valid);
  });

  it("rejects a live-text claim that carries text", () => {
    const method = WS_METHODS()["push.setThreadSubscriptions"];
    expect(method.params.safeParse({ threadIds: ["thread-1"],
      progressCursors: { "thread-1": { epoch: "runtime-epoch", sequence: 4, liveShown: true, text: "unsaved tail" } } }).success).toBe(false);
  });

  it("parses structured canonical recovery results", () => {
    const method = WS_METHODS()["push.setThreadSubscriptions"];
    const result = { canonicalRecoveries: [] };

    const parsed = method.result.safeParse(result);

    expect(parsed.success).toBe(true);
    if (!parsed.success) {
      throw new Error(parsed.error.message);
    }
    expect(parsed.data).toEqual(result);
  });

  it("rejects malformed subscription replay results", () => {
    const method = WS_METHODS()["push.setThreadSubscriptions"];

    expect(method.result.safeParse({
      canonicalRecoveries: [{ threadId: "thread-1" }],
    }).success).toBe(false);
  });

  it("keeps legacy single-thread subscription methods available", () => {
    expect(WS_METHODS()["push.subscribeThread"]).toBeDefined();
    expect(WS_METHODS()["push.unsubscribeThread"]).toBeDefined();
  });

  it("bounds deletion identifiers before lifecycle barriers retain them", () => {
    for (const methodName of ["workspace.delete", "workspace.forceDelete"] as const) {
      const method = WS_METHODS()[methodName];
      expect(method.params.safeParse({ id: "workspace-1" }).success).toBe(true);
      expect(method.params.safeParse({ id: "" }).success).toBe(false);
      expect(method.params.safeParse({ id: "x".repeat(257) }).success).toBe(false);
    }

    const threadDelete = WS_METHODS()["thread.delete"];
    expect(threadDelete.params.safeParse({ threadId: "thread-1", cleanupWorktree: false }).success).toBe(true);
    expect(threadDelete.params.safeParse({ threadId: "", cleanupWorktree: false }).success).toBe(false);
    expect(threadDelete.params.safeParse({ threadId: "x".repeat(257), cleanupWorktree: false }).success).toBe(false);
  });
});
