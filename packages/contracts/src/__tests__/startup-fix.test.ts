import { describe, expect, it } from "vitest";
import { StartupFixSchema, StartupFixStartInputSchema, StartupFixStopInputSchema, StartupFixListInputSchema, StartupFixListResultSchema, StartupFixTargetSchema } from "../startup-fix.js";
import { ThreadStartupStepDetailSchema } from "../thread-startup.js";

describe("startup fix contracts", () => {
  it("bounds action note message identifiers", () => {
    const input = { threadId: "parent", clientRequestId: crypto.randomUUID(), target: { kind: "action", messageId: "x".repeat(256) } };
    expect(StartupFixStartInputSchema().parse(input).target).toEqual(input.target);
    for (const messageId of ["", "x".repeat(257)]) {
      expect(StartupFixStartInputSchema().safeParse({ ...input, target: { kind: "action", messageId } }).success).toBe(false);
    }
  });

  it("accepts setup without trusting client-supplied attempt identity", () => {
    const input = { threadId: "parent", clientRequestId: crypto.randomUUID(), target: { kind: "setup" } };
    expect(StartupFixStartInputSchema().parse(input).target).toEqual({ kind: "setup" });
    expect(StartupFixStartInputSchema().safeParse({ ...input, target: { kind: "setup", attemptId: "stale" } }).success).toBe(false);
    expect(StartupFixStartInputSchema().safeParse({ ...input, clientRequestId: "bad" }).success).toBe(false);
  });

  it("requires the correct identity for each target and rejects unknown fields", () => {
    expect(StartupFixTargetSchema().parse({ kind: "action", actionId: "serve", runId: "run-1" })).toEqual({ kind: "action", actionId: "serve", runId: "run-1" });
    for (const target of [
      { kind: "setup", actionId: "install" },
      { kind: "action", actionId: "serve", attemptId: "attempt-1" },
      { kind: "setup", actionId: "install", attemptId: "attempt-1", runId: "run-1" },
    ]) expect(StartupFixTargetSchema().safeParse(target).success).toBe(false);
  });

  it.each([StartupFixStopInputSchema, StartupFixListInputSchema])("bounds parent thread identifiers on reads and stops", (schema) => {
    expect(schema().parse({ threadId: "parent" })).toEqual({ threadId: "parent" });
    expect(schema().safeParse({ threadId: "" }).success).toBe(false);
    expect(schema().safeParse({ threadId: "x".repeat(257) }).success).toBe(false);
    expect(schema().safeParse({ threadId: "parent", fixId: crypto.randomUUID() }).success).toBe(false);
  });

  it("validates persisted outcomes and bounded relationship history", () => {
    const fix = {
      fixId: crypto.randomUUID(), parentThreadId: "parent", fixThreadId: "child",
      target: { kind: "setup", actionId: "install", attemptId: "attempt-1" },
      state: "completed", stopCause: null, followUp: "pending",
      createdAt: "2026-12-08T10:00:00.000Z", endedAt: "2026-12-08T10:01:00.000Z", revision: 2,
    };
    expect(StartupFixSchema().parse(fix).followUp).toBe("pending");
    expect(StartupFixSchema().safeParse({ ...fix, state: "unknown" }).success).toBe(false);
    expect(StartupFixListResultSchema().safeParse({ asParent: Array.from({ length: 17 }, () => fix), asFix: null }).success).toBe(false);
  });

  it("retains the repair skip reason in startup details", () => {
    expect(ThreadStartupStepDetailSchema().parse({ phase: "setup", skipReason: "fixing-setup" })).toEqual({ phase: "setup", skipReason: "fixing-setup" });
    expect(ThreadStartupStepDetailSchema().safeParse({ phase: "setup", skipReason: "unknown" }).success).toBe(false);
  });
});
